import type { ConnectorType } from "../models/station";
import { haversineKm, inIndonesia } from "../utils/geo";

/** What we read of a station at Open Charge Map: https://openchargemap.org/develop/api */
export type OcmPoint = {
  ID: number;
  DataProviderID?: number | null;
  OperatorID?: number | null;
  UsageTypeID?: number | null;
  UsageCost?: string | null;
  StatusTypeID?: number | null;
  SubmissionStatusTypeID?: number | null;
  DateLastVerified: string;
  AddressInfo: {
    Title: string;
    AddressLine1?: string | null;
    AddressLine2?: string | null;
    Town?: string | null;
    StateOrProvince?: string | null;
    Latitude: number;
    Longitude: number;
  };
  Connections?:
    | {
        ConnectionTypeID?: number | null;
        PowerKW?: number | null;
        Quantity?: number | null;
        StatusTypeID?: number | null;
      }[]
    | null;
};

/** A station that is really there. Leaves out whatever nobody knows. */
export type RealStation = {
  /** The number that Open Charge Map gave it. */
  id: number;
  /** When somebody last made sure of it, such as "2026-11-12". */
  verified: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  operator?: string;
  connectors: { type: ConnectorType; powerKW: number; ports: number }[];
  perKwh?: number;
  closed?: true;
};

const PLUGS: Record<number, ConnectorType> = {
  33: "CCS2",
  25: "Type2",
  1036: "Type2",
  2: "CHAdeMO",
};

// Only what was written for Open Charge Map itself is under CC BY 4.0. What it took over
// from others is under the licence of each of them.
const OWN_DATA = 1;
const PUBLISHED = [100, 200];
const PRIVATE = [2, 3, 6];
const OUT_OF_ORDER = [30, 100];
// Planned, taken down, or there twice.
const NOT_THERE = [150, 200, 210];

// The same range as for the prices that an admin is asked to look at again.
const PRICE_RANGE = [500, 10_000];

const has = (list: number[], id?: number | null) => id != null && list.includes(id);

const tidy = (text?: string | null) =>
  (text ?? "").replace(/\s+/g, " ").replace(/^[ ,]+|[ ,]+$/g, "");

/** People put the name, the town and the province in several lines at once. */
const addressOf = (
  { AddressLine1, AddressLine2, Town, StateOrProvince }: OcmPoint["AddressInfo"],
  name: string,
) => {
  const parts: string[] = [];
  const lines = [AddressLine1, AddressLine2, Town, StateOrProvince].map(tidy);
  for (const part of lines.flatMap((line) => line.split(/ ?, ?/))) {
    const wanted = part.toLowerCase();
    // "Jawa Barat 40972" and "Jakarta Pusat" say the province too.
    const isSaid = parts.some(
      (said) =>
        said.toLowerCase() === wanted || said.toLowerCase().startsWith(`${wanted} `),
    );
    if (part && wanted !== name.toLowerCase() && !isSaid) parts.push(part);
  }
  return parts.join(", ");
};

/** "PLN (Indonesia)" is "PLN" to everybody here. Names in brackets say that it is not known. */
const operatorOf = (title = "") => {
  if (!title || title.startsWith("(")) return undefined;
  const name = title.replace(/ \(?Indonesia\)?$/, "");
  return name === "CHARGE+" ? "Charge+" : name;
};

// "2.467", "2,467" and "2467" are the same price. Two digits at the end are cents.
const toNumber = (text: string) => {
  const cents = /[.,](\d{1,2})$/.exec(text)?.[1] ?? "";
  const whole = cents ? text.slice(0, -cents.length - 1) : text;
  return Number(`${whole.replace(/[.,]/g, "")}.${cents}`);
};

/** The price per kWh, when the text has exactly one. */
const priceOf = (text?: string | null) => {
  const [least, most] = PRICE_RANGE;
  const prices = [...(text ?? "").matchAll(/(\d[\d.,]*\d|\d)(?: ?\/ ?(\w+))?/g)]
    .filter(([, , unit = "kWh"]) => unit.toLowerCase() === "kwh")
    .map(([, amount]) => toNumber(amount))
    .filter((amount) => amount >= least && amount <= most);
  return prices.length === 1 ? prices[0] : undefined;
};

const connectorsOf = (rows: NonNullable<OcmPoint["Connections"]>) => {
  const connectors: RealStation["connectors"] = [];
  for (const { ConnectionTypeID, PowerKW: powerKW, Quantity } of rows) {
    const type = PLUGS[ConnectionTypeID ?? 0];
    if (!type || !powerKW) continue;
    const ports = Quantity ?? 1;
    const same = connectors.find((row) => row.type === type && row.powerKW === powerKW);
    if (same) same.ports += ports;
    else connectors.push({ type, powerKW, ports });
  }
  return connectors;
};

const SKIPPED = {
  otherProvider: 0,
  unpublished: 0,
  private: 0,
  notThere: 0,
  abroad: 0,
  noPlug: 0,
};

/** Why a station is not taken over. */
export type SkipReason = keyof typeof SKIPPED;

const toStation = (
  point: OcmPoint,
  operators: Map<number, string>,
): RealStation | SkipReason => {
  const { AddressInfo: place, StatusTypeID } = point;
  if (point.DataProviderID !== OWN_DATA) return "otherProvider";
  if (!has(PUBLISHED, point.SubmissionStatusTypeID)) return "unpublished";
  if (has(PRIVATE, point.UsageTypeID)) return "private";
  if (has(NOT_THERE, StatusTypeID)) return "notThere";
  if (!inIndonesia(place.Latitude, place.Longitude)) return "abroad";

  const plugs = connectorsOf(point.Connections ?? []);
  if (!plugs.length) return "noPlug";
  const working = connectorsOf(
    (point.Connections ?? []).filter(
      ({ StatusTypeID: status }) => !has([...OUT_OF_ORDER, ...NOT_THERE], status),
    ),
  );
  const closed = has(OUT_OF_ORDER, StatusTypeID) || !working.length;

  const name = tidy(place.Title);
  // To about ten centimetres.
  const lat = Number(place.Latitude.toFixed(6));
  const lng = Number(place.Longitude.toFixed(6));
  const operator = operatorOf(operators.get(point.OperatorID ?? 0));
  const perKwh = priceOf(point.UsageCost);

  return {
    id: point.ID,
    verified: point.DateLastVerified.slice(0, 10),
    name,
    address: addressOf(place, name) || `${lat}, ${lng}`,
    lat,
    lng,
    ...(operator ? { operator } : {}),
    connectors: closed ? plugs : working,
    ...(perKwh ? { perKwh } : {}),
    ...(closed ? { closed } : {}),
  };
};

/** The same station, for when another one has its name and address. */
export const tellApart = (station: RealStation): RealStation => ({
  ...station,
  address: `${station.address} (${station.lat}, ${station.lng})`,
});

// The database does not take two stations with one name and address.
const keyOf = ({ name, address }: RealStation) => `${name}|${address}`.toLowerCase();

const SAME_PLACE_KM = 0.5;

const isSamePlace = (a: RealStation, b: RealStation) =>
  a.operator === b.operator && haversineKm(a, b) <= SAME_PLACE_KM;

/**
 * Turns what Open Charge Map knows about Indonesia into stations of ours.
 *
 * `operators` has the names that go with their numbers, from its reference data.
 */
export const collectStations = (
  points: OcmPoint[],
  operators: Map<number, string>,
) => {
  const skipped: Record<SkipReason, number> = { ...SKIPPED };
  const latest = new Map<string, RealStation>();
  let merged = 0;

  for (const point of points) {
    const station = toStation(point, operators);
    if (typeof station === "string") {
      skipped[station] += 1;
      continue;
    }
    const key = keyOf(station);
    const twin = latest.get(key);
    if (!twin) {
      latest.set(key, station);
    } else if (isSamePlace(twin, station)) {
      merged += 1;
      if (twin.verified < station.verified) latest.set(key, station);
    } else {
      const namesake = tellApart(station);
      latest.set(keyOf(namesake), namesake);
    }
  }

  return {
    stations: [...latest.values()].sort((a, b) => a.id - b.id),
    skipped,
    merged,
  };
};
