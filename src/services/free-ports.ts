import type { ClientSession, Types } from "mongoose";

import ChargingTicket from "../models/charging-ticket";

// Only a real station leaves out its free ports, and nobody charges there with this app.
type Row = { type: string; ports: number; availablePorts?: number | null };

const total = (numbers: number[]) => numbers.reduce((sum, n) => sum + n, 0);

/** The free ports of each row of one connector type, as many as can be true. */
export const possibleFree = (rows: Row[], inUse: number): number[] => {
  const free = rows.map(({ ports, availablePorts }) =>
    Math.min(Math.max(availablePorts ?? 0, 0), ports)
  );
  const room = Math.max(0, total(rows.map(({ ports }) => ports)) - inUse);
  let excess = Math.max(0, total(free) - room);
  return free.map((count) => {
    const cut = Math.min(count, excess);
    excess -= cut;
    return count - cut;
  });
};

/**
 * The free ports of each connector of a station, corrected where they cannot be true:
 * below zero, or more than the running sessions leave.
 *
 * It never adds a port. A lower count is not a mistake we can see: an admin may have
 * closed a broken port, and the demo stations are partly taken on purpose.
 */
export const possibleFreePorts = async (
  stationId: Types.ObjectId,
  connectors: Row[],
  session?: ClientSession
): Promise<number[]> => {
  const running = await ChargingTicket.find(
    { station: stationId, chargingStatus: "IN_PROGRESS", portReserved: true },
    { connectorType: 1 }
  )
    .session(session ?? null)
    .lean();

  const free = connectors.map(({ availablePorts }) => availablePorts ?? 0);
  for (const type of new Set(connectors.map((row) => row.type))) {
    const at = connectors.flatMap((row, i) => (row.type === type ? [i] : []));
    const inUse = running.filter((ticket) => ticket.connectorType === type).length;
    possibleFree(at.map((i) => connectors[i]), inUse).forEach((count, i) => {
      free[at[i]] = count;
    });
  }
  return free;
};
