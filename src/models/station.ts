import { Schema, model } from "mongoose";

// Nobody tells us which ports of a real station are taken, so those are UNKNOWN or OFFLINE.
export type Availability = "AVAILABLE" | "BUSY" | "OFFLINE" | "UNKNOWN";
export const CONNECTOR_TYPES = ["CCS2", "Type2", "CHAdeMO"] as const;
export type ConnectorType = (typeof CONNECTOR_TYPES)[number];

export type Connector = {
  type: ConnectorType;
  powerKW: number;
  ports: number; // total ports of this connector type
  /** Currently available ports. Only samples have it. */
  availablePorts?: number;
};

export type StationPhoto = {
  label: string;
  gradient: string;
};

export type StationPricing = {
  currency: string;
  /** Only left out at a real station whose price nobody wrote down. */
  perKwh?: number;
  fastPerKwh?: number;
  ultraFastPerKwh?: number;
  fastServiceFee?: number;
  ultraFastServiceFee?: number;
  perMinute?: number;
  parkingFee?: string;
};

/** Where a real station comes from. */
export type StationSource = {
  /** Its number at Open Charge Map. */
  id: number;
  /** When somebody there last made sure of it. */
  verifiedAt: Date;
  /** Out of order, according to Open Charge Map. */
  closed?: boolean;
  /** No longer at Open Charge Map. Its page stays, for whoever kept the link. */
  gone?: boolean;
};

export type Station = {
  id: string;
  /**
   * Only a station that is really there has one, and it is only here for information.
   * All others are samples, to try buying a ticket and charging with.
   */
  source?: StationSource;
  /** Who runs it. Only known of real stations. */
  operator?: string;
  /** Closed by an admin, whatever Open Charge Map says. Only used at real stations. */
  closedByAdmin?: boolean;
  name: string;
  lat: number;
  lng: number;
  address: string;
  connectors: Connector[];
  status: Availability;
  lastUpdatedISO: string;
  /** When an admin last put it back online. */
  reopenedAt?: Date;
  photos: StationPhoto[];
  // Public path of the station's uploaded feature (hero) image, e.g.
  // "uploads/images/2026/07/<uuid>.png". Optional — falls back to the gradient
  // `photos` placeholders on the client when absent. Stored/cleaned up with the
  // same helpers as the user profile image (utils/image-paths.ts).
  featuredImage?: string | null;
  pricing: StationPricing;
  amenities: string[];
  notes?: string;
  // Denormalized rating aggregates, kept in sync by recomputeStationRating()
  // (services/station-review-service.ts) so the list/detail payloads carry ratings
  // without a per-station join. Optional on write (schema defaults both to 0); always
  // present on reads.
  ratingAverage?: number;
  ratingCount?: number;
  trustScore?: number | null;
  trustSampleCount?: number;
  trustUpdatedAt?: Date;
  /** More people could not charge there in the last week than could. */
  reportedBroken?: boolean;
  location?: { type: "Point"; coordinates: [number, number] };
};

const connectorSchema = new Schema(
  {
    type: {
      type: String,
      enum: CONNECTOR_TYPES,
      required: true,
    },
    powerKW: { type: Number, required: true },
    ports: { type: Number, required: true },
    availablePorts: { type: Number },
  },
  { _id: false }
);

const stationPhotoSchema = new Schema(
  {
    label: { type: String, required: true },
    gradient: { type: String, required: true },
  },
  { _id: false }
);

const stationPricingSchema = new Schema(
  {
    currency: { type: String, required: true },
    perKwh: { type: Number },
    fastPerKwh: { type: Number, min: 0 },
    ultraFastPerKwh: { type: Number, min: 0 },
    // Asked once per session, on top of the price per kWh.
    fastServiceFee: { type: Number, min: 0 },
    ultraFastServiceFee: { type: Number, min: 0 },
    perMinute: { type: Number },
    parkingFee: { type: String },
  },
  { _id: false }
);

// GeoJSON Point sub-schema (defined separately so the parent schema's TS type
// inference stays clean and the `type` discriminator isn't misread).
const pointSchema = new Schema(
  {
    type: { type: String, enum: ["Point"], default: "Point" },
    coordinates: { type: [Number], default: undefined }, // [lng, lat]
  },
  { _id: false }
);

const sourceSchema = new Schema(
  {
    id: { type: Number, required: true },
    verifiedAt: { type: Date, required: true },
    closed: { type: Boolean },
    gone: { type: Boolean },
  },
  { _id: false }
);

const stationSchema = new Schema({
  source: { type: sourceSchema, default: undefined },
  operator: { type: String },
  closedByAdmin: { type: Boolean },
  name: { type: String, required: true },
  lat: { type: Number, required: true },
  lng: { type: Number, required: true },
  address: { type: String, required: true },
  connectors: { type: [connectorSchema], required: true },
  status: {
    type: String,
    enum: ["AVAILABLE", "BUSY", "OFFLINE", "UNKNOWN"],
    required: true,
  },
  lastUpdatedISO: { type: String, required: true },
  reopenedAt: { type: Date },
  photos: { type: [stationPhotoSchema], default: [], required: true },
  // Uploaded feature-image public path (see the Station type). Nullable so the
  // update controller can clear it; absent on stations that never set one.
  featuredImage: { type: String, default: undefined },
  pricing: { type: stationPricingSchema, required: true },
  amenities: { type: [String], default: [], required: true },
  notes: { type: String },
  // Denormalized review aggregates (see recomputeStationRating). ratingAverage is
  // rounded to one decimal; both default to 0 for stations with no reviews yet.
  ratingAverage: { type: Number, default: 0, min: 0, max: 5 },
  ratingCount: { type: Number, default: 0, min: 0 },
  // Denormalized check-in aggregate (see services/station-trust.ts and
  // recomputeStationTrust). trustScore is deliberately NULLABLE rather than
  // defaulting to 0: "no evidence" and "everyone says it's broken" are opposite
  // facts, and a default would make them indistinguishable to every consumer.
  trustScore: { type: Number, default: null, min: 0, max: 100 },
  trustSampleCount: { type: Number, default: 0, min: 0 },
  trustUpdatedAt: { type: Date },
  // Worked out together with the score, which takes four people before it says anything.
  reportedBroken: { type: Boolean, default: false },
  // Raised with every reservation and every ticket, so that two at the same time cannot
  // both miss the other one (see controllers/reservation-controllers.ts), nor miss that the
  // station is being deleted. Nobody reads it.
  reservationSeq: { type: Number, select: false },
  // GeoJSON point for 2dsphere geo-queries ($geoNear). Kept in sync with lat/lng.
  location: { type: pointSchema, index: "2dsphere", default: undefined },
});

// The seed pipeline dedupes on (name, address) in application code, which is a
// read-then-write: two instances booting together both see an empty collection and
// both insert the full catalogue. This makes the database the arbiter instead, so
// the loser of that race gets E11000 rather than a duplicated station list.
stationSchema.index({ name: 1, address: 1 }, { unique: true });
stationSchema.index(
  { "source.id": 1 },
  { unique: true, partialFilterExpression: { "source.id": { $exists: true } } }
);

// Every query for a list has one of these in it. A driver should not be sent to a sample,
// and nothing can be bought at a real station.
export const REAL_STATIONS = {
  "source.id": { $exists: true },
  "source.gone": { $ne: true },
};
export const SAMPLE_STATIONS = { source: { $exists: false } };

// The GeoJSON `location` is populated wherever stations are written:
//   - admin create/update controllers (station-admin.ts) via toGeoPoint(lat, lng)
//   - the seed pipeline (ensure-stations.ts)
//   - the one-off backfill script (scripts/backfill-station-location.ts)
// (A save hook is intentionally avoided — it would also need to cover insertMany,
//  and Mongoose's inferred Schema type doesn't expose .pre cleanly here.)
export const toGeoPoint = (
  lat: unknown,
  lng: unknown
): { type: "Point"; coordinates: [number, number] } | undefined => {
  if (typeof lat === "number" && typeof lng === "number") {
    return { type: "Point", coordinates: [lng, lat] };
  }
  return undefined;
};

export default model("Station", stationSchema);
