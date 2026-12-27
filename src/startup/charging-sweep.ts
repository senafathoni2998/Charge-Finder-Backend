import mongoose, { type Types } from "mongoose";

import ChargingTicket from "../models/charging-ticket";
import Station from "../models/station";
import { logger } from "../logger";
import { reconcileChargingTickets } from "./reconcile-charging";

type Row = { ports: number; availablePorts: number };

const total = (numbers: number[]) => numbers.reduce((sum, n) => sum + n, 0);

/** The free ports of each row of one connector type, as many as can be true. */
const possibleFree = (rows: Row[], inUse: number): number[] => {
  const free = rows.map(({ ports, availablePorts }) =>
    Math.min(Math.max(availablePorts, 0), ports)
  );
  const room = Math.max(0, total(rows.map(({ ports }) => ports)) - inUse);
  let excess = Math.max(0, total(free) - room);
  return free.map((count) => {
    const cut = Math.min(count, excess);
    excess -= cut;
    return count - cut;
  });
};

const repairStation = (stationId: Types.ObjectId) =>
  mongoose.connection.transaction(async (session) => {
    const station = await Station.findById(stationId, { connectors: 1 })
      .session(session)
      .lean();
    const running = await ChargingTicket.find(
      { station: stationId, chargingStatus: "IN_PROGRESS", portReserved: true },
      { connectorType: 1 }
    )
      .session(session)
      .lean();

    const connectors = station?.connectors ?? [];
    const corrections: Record<string, number> = {};
    for (const type of new Set(connectors.map((row) => row.type))) {
      const rows = connectors.flatMap((row, at) =>
        row.type === type ? [{ ...row, at }] : []
      );
      const inUse = running.filter((ticket) => ticket.connectorType === type).length;
      possibleFree(rows, inUse).forEach((free, i) => {
        if (free !== rows[i].availablePorts) {
          corrections[`connectors.${rows[i].at}.availablePorts`] = free;
        }
      });
    }

    if (Object.keys(corrections).length === 0) {
      return false;
    }
    await Station.updateOne(
      { _id: stationId },
      { $set: { ...corrections, lastUpdatedISO: new Date().toISOString() } },
      { session }
    );
    return true;
  });

/**
 * Puts port counts right that cannot be true: below zero, or more free than the
 * running sessions leave. Answers how many stations were wrong.
 *
 * It never adds a port. A lower count is not a mistake we can see: an admin may have
 * closed a broken port, and the demo stations are partly taken on purpose.
 */
export const repairStationPorts = async (): Promise<number> => {
  const withSessions = await ChargingTicket.distinct("station", {
    chargingStatus: "IN_PROGRESS",
  });
  const suspects = await Station.find(
    {
      $or: [
        { _id: { $in: withSessions } },
        { "connectors.availablePorts": { $lt: 0 } },
        {
          $expr: {
            $anyElementTrue: {
              $map: {
                input: "$connectors",
                in: { $gt: ["$$this.availablePorts", "$$this.ports"] },
              },
            },
          },
        },
      ],
    },
    { _id: 1 }
  ).lean();

  let repaired = 0;
  for (const { _id } of suspects) {
    if (await repairStation(_id)) {
      repaired += 1;
    }
  }
  return repaired;
};

/**
 * Everything that has to be put right about sessions, at start and every few minutes.
 * Never throws: a server that cannot do this yet can still serve people.
 */
export const sweepCharging = async (): Promise<void> => {
  // First, because this ends sessions, which gives ports back and can make the index
  // below possible.
  await reconcileChargingTickets();

  try {
    const repaired = await repairStationPorts();
    if (repaired > 0) {
      logger.warn({ repaired }, "Corrected impossible port counts");
    }
  } catch (err) {
    logger.error({ err }, "Checking the port counts failed");
  }

  try {
    // Refused while an account still has two sessions from before the rule. Those end
    // by themselves within minutes, and after that this does nothing.
    await ChargingTicket.createIndexes();
  } catch (err) {
    logger.warn({ err }, "One session per account is not enforced yet, trying again later");
  }
};
