import mongoose from "mongoose";

import ChargingTicket from "../../models/charging-ticket";
import Station from "../../models/station";
import User from "../../models/user";
import Vehicle from "../../models/vehicle";
import { possibleFreePorts } from "../free-ports";
import { calculateBatteryStatus } from "../vehicle-battery-service";
import { clampBatteryPercent } from "./battery";
import { resolveId } from "./snapshot";
import {
  recordChargingHistory,
  type ChargingHistoryOutcome,
} from "../charging-history-service";

const updateVehicleBatteryPercentage = async (
  vehicleId: unknown,
  batteryPercent: number | null | undefined,
  session?: mongoose.ClientSession
) => {
  const resolvedVehicleId = resolveId(vehicleId);

  if (
    !resolvedVehicleId ||
    typeof batteryPercent !== "number" ||
    !Number.isFinite(batteryPercent)
  ) {
    return { ok: false };
  }

  const normalizedPercent = clampBatteryPercent(batteryPercent);
  const batteryStatus = calculateBatteryStatus(normalizedPercent);
  const options = session ? { session } : undefined;

  const result = await Vehicle.updateOne(
    { _id: resolvedVehicleId },
    {
      $set: {
        batteryPercent: normalizedPercent,
        batteryStatus,
        lastBatteryUpdatedAt: new Date(),
      },
    },
    options
  );

  return { ok: result.matchedCount > 0, batteryPercent: normalizedPercent };
};

export type VehicleChargingStatus = "IDLE" | "CHARGING";

const setVehicleChargingStatus = async (
  vehicleId: string,
  chargingStatus: VehicleChargingStatus,
  session?: mongoose.ClientSession
) => {
  if (!vehicleId) {
    return { ok: false };
  }

  const options = session ? { session } : undefined;
  const result = await Vehicle.updateOne(
    { _id: vehicleId },
    { $set: { chargingStatus, lastBatteryUpdatedAt: new Date() } },
    options
  );

  return { ok: result.matchedCount > 0 };
};

const setActiveVehicleChargingStatus = async (
  userId: string,
  chargingStatus: VehicleChargingStatus,
  session?: mongoose.ClientSession
) => {
  if (!userId) {
    return { ok: false };
  }

  const options = session ? { session } : undefined;
  const result = await Vehicle.updateOne(
    { owner: userId, active: true },
    { $set: { chargingStatus, lastBatteryUpdatedAt: new Date() } },
    options
  );

  return { ok: result.matchedCount > 0 };
};

const clearChargingStatusForUserVehicles = async (
  userId: string,
  session?: mongoose.ClientSession
) => {
  if (!userId) {
    return;
  }

  const options = session ? { session } : undefined;
  await Vehicle.updateMany(
    { owner: userId, chargingStatus: "CHARGING" },
    { $set: { chargingStatus: "IDLE", lastBatteryUpdatedAt: new Date() } },
    options
  );
};

type AdjustAvailabilityResult = {
  ok: boolean;
  reason?: "no_available_ports" | "not_found";
};

const adjustStationConnectorAvailability = async (
  stationId: string,
  connectorType: string,
  delta: number,
  session?: mongoose.ClientSession
): Promise<AdjustAvailabilityResult> => {
  if (!stationId || !connectorType || !Number.isFinite(delta) || delta === 0) {
    return { ok: false, reason: "not_found" };
  }

  const options = session ? { session } : undefined;
  // Connector availability is real station data, so stamp lastUpdatedISO in the
  // same atomic update. Otherwise the "Updated Xm ago" UI reflects only the last
  // admin edit, never the start/complete/cancel-charging port changes that flow
  // through here — lastUpdatedISO is otherwise written only on the admin path.
  const $set = { lastUpdatedISO: new Date().toISOString() };

  if (delta < 0) {
    // Use $elemMatch so the type filter, the availability guard, and the positional
    // ($) update all bind to the SAME connector. With separate dotted conditions
    // MongoDB can satisfy "some connector has the type" and "some (other) connector
    // has ports", then decrement the wrong element below zero (overbooking).
    const taken = await Station.updateOne(
      {
        _id: stationId,
        connectors: {
          $elemMatch: { type: connectorType, availablePorts: { $gt: 0 } },
        },
      },
      { $inc: { "connectors.$.availablePorts": delta }, $set },
      options
    );
    return taken.matchedCount > 0
      ? { ok: true }
      : { ok: false, reason: "no_available_ports" };
  }

  // A port comes back when its ticket is gone. A ticket that is still there counts as
  // somebody using it.
  // A station can list one type twice, and a port only fits where one is missing.
  // $elemMatch cannot compare two fields, so look first.
  const station = await Station.findById(stationId, { connectors: 1 }, options).lean();
  const row =
    station?.connectors.findIndex(
      (item) =>
        item.type === connectorType &&
        (item.availablePorts ?? 0) + delta <= item.ports
    ) ?? -1;
  if (!station || row < 0) {
    return { ok: false, reason: "not_found" };
  }

  // An admin can have taken ports away from under the cars that are still charging.
  const availablePorts = station.connectors[row].availablePorts ?? 0;
  const free = await possibleFreePorts(
    station._id,
    station.connectors.map((item, i) =>
      i === row ? { ...item, availablePorts: availablePorts + delta } : item
    ),
    session
  );
  const field = `connectors.${row}.availablePorts`;
  const returned = await Station.updateOne(
    { _id: stationId, [field]: availablePorts },
    { $set: { ...$set, [field]: free[row] } },
    options
  );
  return returned.matchedCount > 0
    ? { ok: true }
    : { ok: false, reason: "not_found" };
};

type FinalizeChargingTicketOptions = {
  ticketSnapshot?: Record<string, unknown>;
  outcome?: ChargingHistoryOutcome;
  endedAt?: Date;
  vehicleBatteryPercent?: number | null;
};

/**
 * Ends a session: the ticket, the port, the car and the history change together, or
 * not at all. Answers false when it had already been ended, by the timer or by
 * another device, so that only one of them tells people about it.
 */
const finalizeChargingTicket = (
  ticketId: string,
  userId: string,
  options: FinalizeChargingTicketOptions = {}
): Promise<boolean> =>
  // This starts over when somebody else ends or starts a session at the same station
  // in the same moment. Without that one of the two got an error, every time.
  mongoose.connection.transaction(async (session) => {
    const ticket = await ChargingTicket.findOneAndDelete({
      _id: ticketId,
    }).session(session);

    if (!ticket) {
      return false;
    }

    await User.updateOne(
      { _id: userId },
      { $pull: { tickets: ticketId } },
      { session }
    );

    // Only release a port if this ticket actually reserved one. connectorType is
    // set at request time, but a reservation only happens when charging starts —
    // releasing on connectorType alone inflates availablePorts above the physical
    // port count for tickets that were requested/cancelled but never started.
    const stationId = resolveId(ticket.station);
    if (ticket.portReserved && ticket.connectorType && stationId) {
      await adjustStationConnectorAvailability(
        stationId,
        ticket.connectorType,
        1,
        session
      );
    }

    const vehicleId = resolveId(ticket.vehicle);
    if (vehicleId) {
      await setVehicleChargingStatus(vehicleId, "IDLE", session);
      await updateVehicleBatteryPercentage(
        vehicleId,
        options.vehicleBatteryPercent,
        session
      );
    } else {
      await clearChargingStatusForUserVehicles(userId, session);
    }

    if (options.ticketSnapshot && options.outcome) {
      await recordChargingHistory({
        userId,
        ticketSnapshot: options.ticketSnapshot,
        outcome: options.outcome,
        endedAt: options.endedAt ?? new Date(),
        session,
      });
    }

    return true;
  });

export {
  adjustStationConnectorAvailability,
  clearChargingStatusForUserVehicles,
  finalizeChargingTicket,
  setActiveVehicleChargingStatus,
  setVehicleChargingStatus,
  updateVehicleBatteryPercentage,
};
