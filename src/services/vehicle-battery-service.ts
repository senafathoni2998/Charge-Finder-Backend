import Vehicle from "../models/vehicle";
import { config } from "../config";

export type BatteryStatus = "FULL" | "HIGH" | "MEDIUM" | "LOW" | "CRITICAL";

export const parseBatteryCapacityDefault = (raw: string | undefined) => {
  if (raw === undefined) {
    return undefined;
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }

  if (trimmed.toLowerCase() === "null") {
    return null;
  }

  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    return undefined;
  }

  return value;
};

const clampBatteryPercent = (value: number) =>
  Math.min(100, Math.max(0, Math.round(value)));

export const backfillVehicleBatteryCapacity = async (
  defaultCapacity: number | null
) => {
  return Vehicle.updateMany(
    { batteryCapacity: { $exists: false } },
    { $set: { batteryCapacity: defaultCapacity } }
  );
};

export const calculateBatteryStatus = (percent: number): BatteryStatus => {
  if (percent >= 80) {
    return "FULL";
  }
  if (percent >= 60) {
    return "HIGH";
  }
  if (percent >= 40) {
    return "MEDIUM";
  }
  if (percent >= 20) {
    return "LOW";
  }
  return "CRITICAL";
};

// The same as in the app: by then most cars have been driven, or charged somewhere else.
const RECENT_MS = 3 * 60 * 60_000;

/** What is in the battery, if that is known and can still be true. */
export const recentLevel = (vehicle: {
  batteryPercent?: number | null;
  lastBatteryUpdatedAt?: Date | null;
}): number | undefined =>
  Date.now() - Number(vehicle.lastBatteryUpdatedAt ?? Date.now()) <= RECENT_MS
    ? (vehicle.batteryPercent ?? undefined)
    : undefined;

/** What a car's record says once its driver, or a charge, says what is in the battery. */
export const batteryLevel = (value: number) => {
  const batteryPercent = clampBatteryPercent(value);
  return {
    batteryPercent,
    batteryStatus: calculateBatteryStatus(batteryPercent),
    lastBatteryUpdatedAt: new Date(),
  };
};

export const ensureVehicleBatteryDefaults = async () => {
  const capacityDefault = parseBatteryCapacityDefault(
    config.batteryCapacityDefault
  );
  if (capacityDefault !== undefined) {
    await backfillVehicleBatteryCapacity(capacityDefault);
  }

  await Vehicle.updateMany(
    { lastBatteryUpdatedAt: { $exists: false } },
    { $set: { lastBatteryUpdatedAt: new Date() } }
  );

  const missingStatus = await Vehicle.find(
    { batteryStatus: { $exists: false }, batteryPercent: { $ne: null } },
    { batteryPercent: 1 }
  ).lean();

  if (missingStatus.length === 0) {
    return;
  }

  const updates = missingStatus.map((vehicle) => {
    const percent = clampBatteryPercent(vehicle.batteryPercent as number);
    const status = calculateBatteryStatus(percent);

    return {
      updateOne: {
        filter: { _id: vehicle._id },
        update: { $set: { batteryPercent: percent, batteryStatus: status } },
      },
    };
  });

  if (updates.length > 0) {
    await Vehicle.bulkWrite(updates, { ordered: false });
  }
};
