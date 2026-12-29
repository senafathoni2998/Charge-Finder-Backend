import { Types, type ClientSession } from "mongoose";

import ChargingHistory from "../models/charging-history";

export type ChargingHistoryOutcome = "COMPLETED" | "CANCELLED";

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null;
};

const resolveId = (value: unknown): string | null => {
  if (!value) {
    return null;
  }

  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "object") {
    if (typeof (value as { id?: unknown }).id === "string") {
      return (value as { id: string }).id;
    }

    if (typeof (value as { _id?: unknown })._id === "string") {
      return (value as { _id: string })._id;
    }

    if ((value as { _id?: { toString?: () => string } })._id?.toString) {
      return (value as { _id: { toString: () => string } })._id.toString();
    }

    if ((value as { toString?: () => string }).toString) {
      const stringified = (value as { toString: () => string }).toString();
      return stringified === "[object Object]" ? null : stringified;
    }
  }

  return null;
};

const clampPercent = (value: number) => {
  if (!Number.isFinite(value)) {
    return null;
  }

  return Math.min(100, Math.max(0, Math.round(value)));
};

const normalizePercent = (value: unknown) => {
  if (typeof value !== "number") {
    return null;
  }

  return clampPercent(value);
};

const normalizeDurationMs = (value: unknown) => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }

  return Math.max(0, Math.round(value));
};

const parseDate = (value: unknown) => {
  if (!value) {
    return null;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  return null;
};

const resolveConnectorType = (value: unknown) => {
  if (value === "CCS2" || value === "Type2" || value === "CHAdeMO") {
    return value;
  }

  return null;
};

const resolveChargingSpeed = (value: unknown) => {
  if (value === "NORMAL" || value === "FAST" || value === "ULTRA_FAST") {
    return value;
  }

  return null;
};

/** A size or a price. */
const normalizeQuantity = (value: unknown) => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }

  return Math.max(0, value);
};

const resolveSnapshotId = (
  snapshot: Record<string, unknown>,
  key: "station" | "vehicle"
) => {
  const direct = resolveId(snapshot[key]);
  if (direct) {
    return direct;
  }

  const infoKey = key === "station" ? "stationInfo" : "vehicleInfo";
  const info = (snapshot as { stationInfo?: unknown; vehicleInfo?: unknown })[
    infoKey
  ];

  if (!info) {
    return null;
  }

  return resolveId(info);
};

const resolveSnapshotInfo = (value: unknown) => {
  return isRecord(value) ? value : null;
};

export const recordChargingHistory = async ({
  userId,
  ticketSnapshot,
  outcome,
  endedAt,
  session,
}: {
  userId: string;
  ticketSnapshot: Record<string, unknown>;
  outcome: ChargingHistoryOutcome;
  endedAt: Date;
  session?: ClientSession;
}) => {
  if (!userId || !ticketSnapshot || !outcome) {
    return null;
  }

  const stationInfo = resolveSnapshotInfo(
    (ticketSnapshot as { stationInfo?: unknown }).stationInfo
  );
  const vehicleInfo = resolveSnapshotInfo(
    (ticketSnapshot as { vehicleInfo?: unknown }).vehicleInfo
  );

  const ticketId = resolveId(ticketSnapshot);
  const stationId = resolveSnapshotId(ticketSnapshot, "station");
  const vehicleId = resolveSnapshotId(ticketSnapshot, "vehicle");

  const startedAt = parseDate(ticketSnapshot.startedAt);
  const endedAtDate = parseDate(endedAt) ?? new Date();

  if (!ticketId) {
    return null;
  }

  // Looked up instead of letting the unique index refuse it: inside a transaction a
  // refused write cancels everything else as well.
  const existing = await ChargingHistory.exists({ ticketId }).session(session ?? null);
  if (existing) {
    return null;
  }

  const historyEntry = new ChargingHistory({
    user: userId,
    ticketId,
    station: stationId ?? undefined,
    stationName: typeof stationInfo?.name === "string" ? stationInfo.name : undefined,
    stationAddress:
      typeof stationInfo?.address === "string" ? stationInfo.address : undefined,
    vehicle: vehicleId ?? undefined,
    vehicleName: typeof vehicleInfo?.name === "string" ? vehicleInfo.name : undefined,
    connectorType: resolveConnectorType(ticketSnapshot.connectorType),
    chargingSpeed: resolveChargingSpeed(ticketSnapshot.chargingSpeed),
    ticketKwh: normalizeQuantity(ticketSnapshot.ticketKwh),
    deliveredKwh: normalizeQuantity(ticketSnapshot.deliveredKwh),
    amountIdr: normalizeQuantity(ticketSnapshot.amountIdr),
    pricePerKwhIdr: normalizeQuantity(ticketSnapshot.pricePerKwhIdr),
    serviceFeeIdr: normalizeQuantity(ticketSnapshot.serviceFeeIdr),
    paymentMethod:
      typeof ticketSnapshot.paymentMethod === "string"
        ? ticketSnapshot.paymentMethod
        : undefined,
    startedAt: startedAt ?? undefined,
    endedAt: endedAtDate,
    outcome,
    progressPercent: normalizePercent(ticketSnapshot.progressPercent) ?? undefined,
    startingBatteryPercent:
      normalizePercent(ticketSnapshot.startingBatteryPercent) ?? undefined,
    batteryPercentage:
      normalizePercent(ticketSnapshot.batteryPercentage) ?? undefined,
    chargingDurationMs:
      normalizeDurationMs(ticketSnapshot.chargingDurationMs) ?? undefined,
  });

  await historyEntry.save(session ? { session } : undefined);

  return historyEntry.toObject({ getters: true });
};

export const fetchChargingHistoryForUser = async (
  userId: string,
  since: Date
) => {
  if (!userId) {
    return [];
  }

  return ChargingHistory.find(
    { user: userId, endedAt: { $gte: since } },
    {
      __v: 0,
    }
  )
    .sort({ endedAt: -1 })
    .lean();
};

const MAX_LISTED = 100;

/** The latest hundred sessions that ended in this time, and what all of them come to. */
export const fetchChargingHistoryBetween = async (
  userId: string,
  from: Date,
  to: Date
) => {
  const theirs = {
    user: new Types.ObjectId(userId),
    endedAt: { $gte: from, $lt: to },
  };

  const [history, [total]] = await Promise.all([
    ChargingHistory.find(theirs, { __v: 0 })
      .sort({ endedAt: -1 })
      .limit(MAX_LISTED)
      .lean(),
    ChargingHistory.aggregate([
      { $match: theirs },
      {
        $group: {
          _id: null,
          sessions: { $sum: 1 },
          deliveredKwh: { $sum: "$deliveredKwh" },
          amountIdr: { $sum: "$amountIdr" },
          unpriced: { $sum: { $cond: [{ $isNumber: "$amountIdr" }, 0, 1] } },
        },
      },
      // 0.1 + 0.2 is 0.30000000000000004.
      { $set: { deliveredKwh: { $round: ["$deliveredKwh", 1] } } },
      { $unset: "_id" },
    ]),
  ]);

  return {
    history,
    total: total ?? { sessions: 0, deliveredKwh: 0, amountIdr: 0, unpriced: 0 },
  };
};
