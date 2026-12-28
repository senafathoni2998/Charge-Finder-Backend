import ChargingTicket from "../models/charging-ticket";
import Reservation from "../models/reservation";
import Station from "../models/station";
import StationCheckIn from "../models/station-check-in";
import { haversineKm } from "../utils/geo";
import { possibleFree } from "./free-ports";
import { openReports, recentSince } from "./station-check-in-service";

const PRICES = ["perKwh", "fastPerKwh", "ultraFastPerKwh"] as const;

// The most that a station may ask per session (Kepmen ESDM 182.K/TL.04/MEM.S/2023).
// The ministry looks at them again every two years.
const HIGHEST_FEES = {
  fastServiceFee: 25_000,
  ultraFastServiceFee: 57_000,
} as const;

/** Something about a station that is probably wrong, with what an admin has to know. */
export type StationIssue =
  | {
      kind: "reportedBroken";
      bad: number;
      people: number;
      latest: Date;
      notes: string[];
    }
  | { kind: "closedReserved"; reservations: number; first: Date }
  | { kind: "closedInUse"; cars: number }
  | { kind: "abroad"; lat: number; lng: number }
  | { kind: "notOnMap" }
  | { kind: "price"; field: (typeof PRICES)[number]; amount: number }
  | {
      kind: "serviceFee";
      field: keyof typeof HIGHEST_FEES;
      amount: number;
      most: number;
    }
  | {
      kind: "freePorts";
      connectorType: string;
      recorded: number;
      possible: number;
    }
  | { kind: "looksFull"; since: string }
  | { kind: "power"; connectorType: string; powerKW: number }
  | { kind: "twin"; address: string; distanceKm: number };

// What harms drivers most comes first.
const WORST_FIRST: StationIssue["kind"][] = [
  "reportedBroken",
  "closedReserved",
  "closedInUse",
  "abroad",
  "notOnMap",
  "price",
  "serviceFee",
  "freePorts",
  "looksFull",
  "power",
  "twin",
];

// Wide on purpose. Nobody can take a station off the list that is right after all.
const PRICE_RANGE = [500, 10_000];
const POWER_RANGE = [2, 500];
// One strip after another, because a single box around the country also holds Kuala
// Lumpur, and the sea where Jakarta ends up without its minus sign.
const INDONESIA = [
  { west: 94.5, east: 100.3, south: -4, north: 6.2 }, // Aceh, Medan, Nias
  { west: 100.3, east: 104.5, south: -6.5, north: 2.6 }, // Riau, Padang, Bengkulu
  { west: 104.5, east: 109.5, south: -8.9, north: 4.9 }, // Natuna, Lampung, Jakarta
  { west: 109.5, east: 114, south: -8.9, north: 2.2 }, // Pontianak, Surabaya
  { west: 114, east: 118.5, south: -9.5, north: 4.5 }, // Tarakan, Bali, Sumbawa
  { west: 118.5, east: 124.5, south: -11.2, north: 2.5 }, // Sulawesi, Flores, Sumba
  { west: 124.5, east: 127.5, south: -11.2, north: 5.7 }, // Talaud, Manado, Timor
  { west: 127.5, east: 141.1, south: -9.5, north: 2.8 }, // Maluku, Papua
];
const TWIN_KM = 1;
// A little over a kilometre, so that a twin is never further than one square away.
const TWIN_SQUARE = 0.01;
// The search finds a station by a copy of its place. Some 50 metres.
const PLACE_DIFFERENCE = 0.0005;
const LOOKS_FULL_MS = 24 * 60 * 60 * 1000;

const MAX_NOTES = 3;
const MAX_STATIONS = 100;

const outside = (value: number, [least, most]: number[]) =>
  value < least || value > most;

const sum = (numbers: number[]) => numbers.reduce((total, n) => total + n, 0);

const plainName = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

const inIndonesia = (lat: number, lng: number) =>
  INDONESIA.some(
    ({ west, east, south, north }) =>
      !outside(lat, [south, north]) && !outside(lng, [west, east]),
  );

const twinKey = (
  { name, lat, lng }: { name: string; lat: number; lng: number },
  up = 0,
  right = 0,
) =>
  [
    plainName(name),
    Math.floor(lat / TWIN_SQUARE) + up,
    Math.floor(lng / TWIN_SQUARE) + right,
  ].join("|");

const AROUND = [-1, 0, 1].flatMap((up) => [-1, 0, 1].map((right) => [up, right]));

const groupBy = <T>(rows: T[], keyOf: (row: T) => unknown) => {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = String(keyOf(row));
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return (key: unknown): T[] => groups.get(String(key)) ?? [];
};

/**
 * Looks through all stations for what is probably wrong, so that an admin finds it
 * before a driver does. It changes nothing: these are guesses.
 */
export const findStationIssues = async (now: Date = new Date()) => {
  const saved = await Station.find(
    {},
    {
      name: 1,
      address: 1,
      lat: 1,
      lng: 1,
      location: 1,
      connectors: 1,
      status: 1,
      lastUpdatedISO: 1,
      reopenedAt: 1,
      pricing: 1,
    },
  )
    .sort({ _id: 1 })
    .lean();
  // Only a script that writes to the database itself can leave these out.
  const stations = saved.map((station) => ({
    ...station,
    connectors: station.connectors ?? [],
    pricing: station.pricing ?? { currency: "IDR", perKwh: 0 },
  }));
  const closed = stations.filter(({ status }) => status === "OFFLINE");

  const [sessions, reservations, reports] = await Promise.all([
    ChargingTicket.find(
      { chargingStatus: "IN_PROGRESS", portReserved: true },
      { station: 1, connectorType: 1 },
    ).lean(),
    Reservation.find(
      {
        station: { $in: closed.map(({ _id }) => _id) },
        status: "ACTIVE",
        endTime: { $gt: now },
      },
      { station: 1, startTime: 1 },
    )
      .sort({ startTime: 1 })
      .lean(),
    StationCheckIn.find(
      { createdAt: { $gte: recentSince(now) } },
      { station: 1, user: 1, outcome: 1, note: 1, createdAt: 1 },
    )
      .sort({ createdAt: -1 })
      .lean(),
  ]);
  const sessionsAt = groupBy(sessions, ({ station }) => station);
  const reservationsAt = groupBy(reservations, ({ station }) => station);
  const reportsAt = groupBy(reports, ({ station }) => station);
  const namesakes = groupBy(stations, (station) => twinKey(station));

  type Listed = (typeof stations)[number];

  const reported = (station: Listed): StationIssue[] => {
    const { broken, bad, people } = openReports(
      reportsAt(station._id),
      station.reopenedAt,
    );
    if (!broken) return [];
    return [
      {
        kind: "reportedBroken",
        bad: bad.length,
        people,
        latest: bad[0].createdAt,
        notes: bad.flatMap(({ note }) => note || []).slice(0, MAX_NOTES),
      },
    ];
  };

  const closedAnyway = (station: Listed): StationIssue[] => {
    const waiting = reservationsAt(station._id);
    const cars = sessionsAt(station._id).length;
    return [
      ...(waiting.length
        ? [
            {
              kind: "closedReserved" as const,
              reservations: waiting.length,
              first: waiting[0].startTime,
            },
          ]
        : []),
      ...(cars ? [{ kind: "closedInUse" as const, cars }] : []),
    ];
  };

  const place = ({ lat, lng, location }: Listed): StationIssue[] => {
    if (!inIndonesia(lat, lng)) {
      return [{ kind: "abroad", lat, lng }];
    }
    const [foundLng, foundLat] = location?.coordinates ?? [];
    const found =
      Math.abs(foundLat - lat) < PLACE_DIFFERENCE &&
      Math.abs(foundLng - lng) < PLACE_DIFFERENCE;
    return found ? [] : [{ kind: "notOnMap" }];
  };

  const prices = ({ pricing }: Listed): StationIssue[] => [
    ...PRICES.flatMap((field) => {
      const amount = pricing[field];
      return amount != null && outside(amount, PRICE_RANGE)
        ? [{ kind: "price" as const, field, amount }]
        : [];
    }),
    ...(Object.keys(HIGHEST_FEES) as (keyof typeof HIGHEST_FEES)[]).flatMap(
      (field) => {
        const amount = pricing[field] ?? 0;
        const most = HIGHEST_FEES[field];
        return amount > most
          ? [{ kind: "serviceFee" as const, field, amount, most }]
          : [];
      },
    ),
  ];

  const ports = (station: Listed): StationIssue[] => {
    const charging = sessionsAt(station._id);
    const types = [...new Set(station.connectors.map(({ type }) => type))];
    return types.flatMap((connectorType) => {
      const rows = station.connectors.filter(({ type }) => type === connectorType);
      const inUse = charging.filter((ticket) => ticket.connectorType === connectorType);
      const recorded = sum(rows.map(({ availablePorts }) => availablePorts));
      const possible = sum(possibleFree(rows, inUse.length));
      return recorded === possible
        ? []
        : [{ kind: "freePorts" as const, connectorType, recorded, possible }];
    });
  };

  // Its status only changes when an admin changes it, and its ports only when somebody
  // charges through this app. So either can be left over from long ago.
  const full = (station: Listed): StationIssue[] => {
    const { status, connectors, lastUpdatedISO: since } = station;
    const free = sum(connectors.map(({ availablePorts }) => availablePorts));
    const looksFull = status === "BUSY" || (status === "AVAILABLE" && free <= 0);
    return looksFull &&
      !sessionsAt(station._id).length &&
      now.getTime() - Date.parse(since) > LOOKS_FULL_MS
      ? [{ kind: "looksFull", since }]
      : [];
  };

  const power = ({ connectors }: Listed): StationIssue[] =>
    connectors
      .filter(({ powerKW }) => outside(powerKW, POWER_RANGE))
      .map(({ type, powerKW }) => ({ kind: "power", connectorType: type, powerKW }));

  // Only the one that was added last, because one of the two has to go. An operator can
  // give all its stations one name, so this only looks at the ones around it.
  const twin = (station: Listed): StationIssue[] => {
    const first = AROUND.flatMap(([up, right]) => namesakes(twinKey(station, up, right)))
      .filter((other) => String(other._id) < String(station._id))
      .find((other) => haversineKm(other, station) <= TWIN_KM);
    return first
      ? [
          {
            kind: "twin",
            address: first.address,
            distanceKm: haversineKm(first, station),
          },
        ]
      : [];
  };

  const rank = ({ issues }: { issues: StationIssue[] }) =>
    WORST_FIRST.indexOf(issues[0].kind);
  const wrong = stations
    .map((station) => ({
      id: String(station._id),
      name: station.name,
      address: station.address,
      issues: [
        ...(station.status === "OFFLINE" ? closedAnyway(station) : reported(station)),
        ...place(station),
        ...prices(station),
        ...ports(station),
        ...full(station),
        ...power(station),
        ...twin(station),
      ],
    }))
    .filter(({ issues }) => issues.length)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));

  return {
    checked: stations.length,
    found: wrong.length,
    stations: wrong.slice(0, MAX_STATIONS),
  };
};
