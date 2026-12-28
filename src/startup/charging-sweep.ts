import mongoose, { type Types } from "mongoose";

import ChargingTicket from "../models/charging-ticket";
import Station from "../models/station";
import { logger } from "../logger";
import { possibleFreePorts } from "../services/free-ports";
import { reconcileChargingTickets } from "./reconcile-charging";

const repairStation = (stationId: Types.ObjectId) =>
  mongoose.connection.transaction(async (session) => {
    const station = await Station.findById(stationId, { connectors: 1 })
      .session(session)
      .lean();
    const connectors = station?.connectors ?? [];
    const free = await possibleFreePorts(stationId, connectors, session);
    const corrections = Object.fromEntries(
      free.flatMap((count, i) =>
        count === connectors[i].availablePorts
          ? []
          : [[`connectors.${i}.availablePorts`, count]]
      )
    );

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
