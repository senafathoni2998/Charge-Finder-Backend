import { Types, type ClientSession } from "mongoose";

import Reservation from "../models/reservation";
import type { ConnectorType } from "../models/station";

// Booking-window bounds. Kept here (not env) since they're product rules, not infra.
export const RESERVATION_LIMITS = {
  MIN_DURATION_MS: 15 * 60 * 1000, // 15 minutes
  MAX_DURATION_MS: 4 * 60 * 60 * 1000, // 4 hours
  MAX_LEAD_MS: 7 * 24 * 60 * 60 * 1000, // 7 days ahead
  PAST_GRACE_MS: 60 * 1000, // allow a 1-min clock skew on "starts in the past"
};

// Two windows [s1,e1) and [s2,e2) overlap iff s1 < e2 AND s2 < e1.
const overlapWindow = (start: Date, end: Date) => ({
  startTime: { $lt: end },
  endTime: { $gt: start },
});

const resolveId = (value: unknown): string | null => {
  if (!value) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof (value as { toString?: () => string }).toString === "function") {
    const stringified = (value as { toString: () => string }).toString();
    return stringified === "[object Object]" ? null : stringified;
  }
  return null;
};

// Shapes a possibly-populated ObjectId ref. A bare ObjectId is typeof "object", so
// exclude ObjectId/Buffer before treating the value as a populated document —
// otherwise reading `.id` would yield the raw 12-byte Buffer instead of the hex id.
const shapeRef = (
  value: unknown,
  pick: string[]
): Record<string, unknown> | string | null => {
  const isPopulated =
    !!value &&
    typeof value === "object" &&
    !(value instanceof Types.ObjectId) &&
    !Buffer.isBuffer(value);
  if (!isPopulated) {
    return resolveId(value);
  }
  const doc = value as Record<string, unknown>;
  const shaped: Record<string, unknown> = {
    id: resolveId(doc._id ?? doc.id),
  };
  for (const key of pick) {
    shaped[key] = doc[key] ?? null;
  }
  return shaped;
};

/**
 * Validates a requested reservation window against the product rules. Returns an error
 * message (for a 422) or null when the window is acceptable.
 */
export const validateReservationWindow = (
  start: Date,
  end: Date,
  now: Date
): string | null => {
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return "Invalid reservation times.";
  }
  if (end.getTime() <= start.getTime()) {
    return "endTime must be after startTime.";
  }
  if (start.getTime() < now.getTime() - RESERVATION_LIMITS.PAST_GRACE_MS) {
    return "startTime cannot be in the past.";
  }
  if (start.getTime() > now.getTime() + RESERVATION_LIMITS.MAX_LEAD_MS) {
    return "Cannot reserve more than 7 days in advance.";
  }
  const durationMs = end.getTime() - start.getTime();
  if (durationMs < RESERVATION_LIMITS.MIN_DURATION_MS) {
    return "Reservation is too short (minimum 15 minutes).";
  }
  if (durationMs > RESERVATION_LIMITS.MAX_DURATION_MS) {
    return "Reservation is too long (maximum 4 hours).";
  }
  return null;
};

/**
 * Number of ports for a connector type on a station document, or null if the station
 * has no connector of that type.
 */
export const getConnectorPorts = (
  station: { connectors?: unknown } | null | undefined,
  connectorType: ConnectorType
): number | null => {
  const connectors = station?.connectors;
  if (!Array.isArray(connectors)) {
    return null;
  }
  // One type can have several rows, each with a power of its own.
  const rows = connectors.filter(
    (c) => c && typeof c === "object" && (c as { type?: unknown }).type === connectorType
  );
  return rows.length
    ? rows.reduce((sum, { ports }) => sum + (typeof ports === "number" ? ports : 0), 0)
    : null;
};

/**
 * How many of these reservations are there at the same time, at the busiest moment of
 * [start, end). Two that follow each other only need one port.
 */
export const peakReservations = (
  reservations: { startTime: Date; endTime: Date }[],
  start: Date,
  end: Date
): number => {
  const heldAt = (moment: Date) =>
    reservations.filter(({ startTime, endTime }) => startTime <= moment && moment < endTime)
      .length;
  // It only ever gets busier when one starts.
  const moments = reservations
    .map(({ startTime }) => startTime)
    .filter((moment) => moment > start && moment < end);
  return Math.max(...[start, ...moments].map(heldAt));
};

/**
 * The most ports of this type that others hold at the same time within [start, end). A
 * new booking fits as long as this is below the number of ports.
 */
export const countReservedPorts = async (
  stationId: string,
  connectorType: ConnectorType,
  start: Date,
  end: Date,
  session?: ClientSession
): Promise<number> =>
  peakReservations(
    await Reservation.find({
      station: stationId,
      connectorType,
      status: "ACTIVE",
      ...overlapWindow(start, end),
    })
      .select({ startTime: 1, endTime: 1 })
      .session(session ?? null)
      .lean(),
    start,
    end
  );

/**
 * Whether the user already holds an ACTIVE reservation overlapping [start, end) (at any
 * station). Used to stop a user from double-booking themselves / hoarding slots.
 */
export const userHasOverlappingReservation = async (
  userId: string,
  start: Date,
  end: Date,
  session?: ClientSession
): Promise<boolean> => {
  const existing = await Reservation.exists({
    user: userId,
    status: "ACTIVE",
    ...overlapWindow(start, end),
  }).session(session ?? null);
  return Boolean(existing);
};

/**
 * Shapes a (lean or hydrated) Reservation document into the API payload. `station` and
 * `vehicle` are exposed as ids, or as `{ id, ...picked }` when populated. `isPast` and
 * `effectiveStatus` are derived from the window so the client can render elapsed
 * reservations without a background sweeper.
 */
export const buildReservationPayload = (
  reservation: Record<string, unknown>,
  now: Date = new Date()
): Record<string, unknown> => {
  const endRaw = reservation.endTime;
  const end =
    endRaw instanceof Date
      ? endRaw
      : typeof endRaw === "string" || typeof endRaw === "number"
        ? new Date(endRaw)
        : null;
  const isPast = end ? end.getTime() < now.getTime() : false;
  const status =
    typeof reservation.status === "string" ? reservation.status : "ACTIVE";

  return {
    id: resolveId(reservation.id ?? reservation._id),
    station:
      shapeRef(reservation.station, ["name", "address", "status"]) ??
      (reservation.stationName ? { id: null, name: reservation.stationName } : null),
    connectorType: reservation.connectorType ?? null,
    startTime: reservation.startTime ?? null,
    endTime: reservation.endTime ?? null,
    status,
    // ACTIVE but elapsed reads as EXPIRED to clients; the stored status stays ACTIVE.
    effectiveStatus: status === "ACTIVE" && isPast ? "EXPIRED" : status,
    isPast,
    vehicle: shapeRef(reservation.vehicle, ["name"]),
    notes: typeof reservation.notes === "string" ? reservation.notes : null,
    createdAt: reservation.createdAt ?? null,
    updatedAt: reservation.updatedAt ?? null,
  };
};
