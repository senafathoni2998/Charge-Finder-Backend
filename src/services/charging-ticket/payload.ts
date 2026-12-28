import { describePayment } from "../payment/payments";
import { appendChargingEstimate } from "./calculations";
import { appendChargingBatteryPercentage } from "./battery";
import { resolveChargingDurationMsFromSnapshot } from "./duration";
import {
  fetchActiveVehicleSnapshot,
  fetchStationSnapshot,
  fetchVehicleSnapshot,
  resolveId,
  toSnapshot,
} from "./snapshot";

const buildChargingTicketPayload = async (
  ticket: any,
  options: { userId?: string; stationId?: string } = {}
) => {
  if (!ticket) {
    return null;
  }

  let ticketSnapshot = toSnapshot(ticket);

  const startedAtValue =
    ticket.startedAt ?? (ticketSnapshot as { startedAt?: unknown }).startedAt;
  const startedAt = startedAtValue ? new Date(startedAtValue as Date) : null;

  const userId = options.userId ?? resolveId(ticket.user);
  const stationId = options.stationId ?? resolveId(ticket.station);
  const ticketVehicleId = resolveId(ticket.vehicle);

  const [stationInfo, vehicleInfo] = await Promise.all([
    fetchStationSnapshot(stationId),
    ticketVehicleId
      ? fetchVehicleSnapshot(ticketVehicleId)
      : fetchActiveVehicleSnapshot(userId),
  ]);

  const durationMs = resolveChargingDurationMsFromSnapshot(
    ticketSnapshot,
    vehicleInfo
  );

  ticketSnapshot = {
    ...ticketSnapshot,
    chargingDurationMs: durationMs,
  };

  ticketSnapshot = appendChargingEstimate(ticketSnapshot, startedAt, durationMs);

  ticketSnapshot = appendChargingBatteryPercentage(
    ticketSnapshot,
    typeof ticketSnapshot.progressPercent === "number"
      ? ticketSnapshot.progressPercent
      : null,
    vehicleInfo
  );

  const { payment, ...rest } = ticketSnapshot as { payment?: unknown };
  return {
    ...rest,
    // How it was paid is part of the ticket once it is used.
    ...(payment && ticket.chargingStatus === "NOT_STARTED"
      ? { payment: await describePayment(payment) }
      : {}),
    stationInfo,
    vehicleInfo,
  };
};

export { buildChargingTicketPayload };
