import { config } from "../config";
import {
  createReservation,
  getAvailability,
} from "../controllers/reservation-controllers";
import { getStationIssues } from "../controllers/admin-controllers";
import {
  createStationCheckIn,
  deleteStation,
  getStationAvailability,
  getStations,
  getTicketQuote,
  requestChargingTicket,
  setStationClosed,
  startCharging,
  updateStation,
} from "../controllers/station-controllers";
import ChargingHistory from "../models/charging-history";
import ChargingTicket from "../models/charging-ticket";
import Reservation from "../models/reservation";
import Station from "../models/station";
import { forgetRealStations, realStations } from "../services/real-stations";
import { recomputeStationTrust } from "../services/station-check-in-service";
import { repairStationPorts } from "../startup/charging-sweep";
import { ensureDemoData } from "../startup/ensure-demo-data";
import { pointAt } from "../utils/geo";
import {
  call,
  makeCharging,
  makeRealStation,
  makeStation,
  makeUser,
  makeVehicle,
  useTestDatabase,
} from "./helpers";

useTestDatabase();

afterEach(() => {
  config.enableDemoData = false;
  forgetRealStations();
});

const HOUR = 3_600_000;
const REFUSED = {
  status: 409,
  body: {
    message:
      "This station is only here for information. Charge there with the app of its operator.",
  },
};

// This app cannot start a charger of PLN. Whoever buys something there has nothing.
describe("at a station that is really there", () => {
  it("nobody can buy a ticket, or ask what one costs", async () => {
    const station = await makeRealStation({ pricing: { currency: "IDR", perKwh: 2467 } });
    const user = await makeUser();
    await makeVehicle(user._id);
    const stationId = String(station._id);

    expect(
      await call(requestChargingTicket, {
        user,
        body: { stationId, connectorType: "CCS2", ticketKwh: 20 },
      }),
    ).toEqual(REFUSED);
    expect(
      await call(getTicketQuote, { user, params: { stationId }, query: { ticketKwh: "20" } }),
    ).toEqual(REFUSED);
    expect(await ChargingTicket.countDocuments()).toBe(0);
  });

  it("nobody can start a charge", async () => {
    const station = await makeRealStation();
    const user = await makeUser();
    await makeVehicle(user._id);

    const { status } = await call(startCharging, {
      user,
      body: { stationId: String(station._id), connectorType: "CCS2" },
    });
    expect(status).toBe(404);
  });

  it("nobody can reserve, or see hours that are free", async () => {
    const station = await makeRealStation();
    const user = await makeUser();
    const window = {
      stationId: String(station._id),
      connectorType: "CCS2",
      startTime: new Date(Date.now() + HOUR).toISOString(),
      endTime: new Date(Date.now() + 2 * HOUR).toISOString(),
    };

    expect(await call(createReservation, { user, body: window })).toEqual(REFUSED);
    expect(await call(getAvailability, { user, query: window })).toEqual(REFUSED);
    expect(await Reservation.countDocuments()).toBe(0);
  });

  it("nothing says how many ports are free", async () => {
    const station = await makeRealStation();
    const { body } = await call(getStationAvailability, {
      params: { stationId: String(station._id) },
    });
    expect(body.availability).toMatchObject({ status: "UNKNOWN" });
    expect(body.availability.connectors).toEqual([
      { type: "CCS2", powerKW: 120, ports: 2 },
    ]);
  });
});

const JAKARTA = { lat: -6.2, lng: 106.8 };
/** This many kilometres north of Jakarta. */
const north = (km: number) => pointAt(JAKARTA, km, 0);

const list = async (query: Record<string, string>, user?: Parameters<typeof call>[1]["user"]) =>
  (await call(getStations, { user, query })).body.stations as Record<string, any>[];
const near = (query: Record<string, string> = {}, user?: Parameters<typeof list>[1]) =>
  list({ lat: "-6.2", lng: "106.8", kind: "real", ...query }, user);
const names = (stations: Record<string, any>[]) => stations.map(({ name }) => name);

describe("the list of real stations", () => {
  it("has what a driver wants to compare, the nearest first", async () => {
    await makeRealStation({ name: "Far", ...north(9) });
    await makeRealStation({
      name: "Near",
      ...north(2),
      address: "Jl. Nyata 2",
      pricing: { currency: "IDR", perKwh: 2467 },
      source: { id: 77, verifiedAt: new Date("2026-11-12") },
    });

    const stations = await near({ radiusKm: "20" });
    expect(names(stations)).toEqual(["Near", "Far"]);
    expect(stations[0]).toEqual({
      id: expect.any(String),
      source: { id: 77 },
      name: "Near",
      address: "Jl. Nyata 2",
      lat: expect.closeTo(north(2).lat, 6),
      lng: expect.closeTo(106.8, 6),
      status: "UNKNOWN",
      operator: "PLN",
      connectors: [{ type: "CCS2", powerKW: 120, ports: 2 }],
      pricing: { currency: "IDR", perKwh: 2467 },
      trustScore: null,
      trustSampleCount: 0,
      reportedBroken: false,
      pictures: [],
      distanceKm: 2,
      isChargingHere: false,
    });
  });

  // There are some 670 around Jakarta. The list of samples stops at 300.
  it("has all of them that are within the distance, and no others", async () => {
    await Station.insertMany(
      Array.from({ length: 340 }, (_, i) => {
        const { lat, lng } = pointAt(JAKARTA, 1 + i / 100, i);
        return {
          name: `SPKLU ${i}`,
          address: "Jl. Nyata 1",
          lat,
          lng,
          location: { type: "Point", coordinates: [lng, lat] },
          connectors: [{ type: "CCS2", powerKW: 120, ports: 2 }],
          status: "UNKNOWN",
          lastUpdatedISO: "2026-11-12T00:00:00.000Z",
          pricing: { currency: "IDR" },
          source: { id: 5000 + i, verifiedAt: new Date("2026-11-12") },
        };
      }),
    );
    expect(await near({ radiusKm: "20" })).toHaveLength(340);
    expect(await near({ radiusKm: "2" })).toHaveLength(101);
    expect(await near({ radiusKm: "20", limit: "5" })).toHaveLength(5);
  });

  it("can be only those with a plug that fits", async () => {
    await makeRealStation({ name: "CCS2" });
    await makeRealStation({
      name: "Type2",
      connectors: [{ type: "Type2", powerKW: 22, ports: 1 }],
    });
    expect(names(await near({ connectorTypes: "Type2,CHAdeMO" }))).toEqual(["Type2"]);
  });

  it("has closed ones, but not ones that are gone", async () => {
    await makeRealStation({ name: "Closed", status: "OFFLINE" });
    await makeRealStation({
      name: "Gone",
      status: "OFFLINE",
      source: { id: 1, verifiedAt: new Date(), gone: true },
    });
    expect(names(await near())).toEqual(["Closed"]);
  });

  it("never has a sample, not even where somebody is charging", async () => {
    const sample = await makeStation();
    const { user } = await makeCharging(sample._id);
    expect(await near({}, user)).toEqual([]);
  });

  it("shows a report at once", async () => {
    const station = await makeRealStation();
    expect((await near())[0].reportedBroken).toBe(false);

    await call(createStationCheckIn, {
      user: await makeUser(),
      params: { stationId: String(station._id) },
      body: { outcome: "BROKEN", ...JAKARTA },
    });
    expect((await near())[0].reportedBroken).toBe(true);
  });

  it.each([
    ["without a place", { kind: "real" }],
    ["of another kind", { lat: "-6.2", lng: "106.8", kind: "both" }],
  ])("is refused %s", async (_, query) => {
    expect(await call(getStations, { query })).toMatchObject({ status: 422 });
  });
});

// Every app that was opened before this version asks without a kind. It would sell tickets
// for a real station.
describe.each([
  ["without a kind", {}],
  ["of samples", { kind: "sample" }],
])("a list %s", (_, kind) => {
  it.each([
    ["nearby", { lat: "-6.2", lng: "106.8", ...kind }],
    ["of everything", kind],
  ])("%s has no real station", async (_place, query) => {
    await makeRealStation();
    await makeStation({ name: "Sample", location: { type: "Point", coordinates: [106.8, -6.2] } });
    expect(names(await list(query as Record<string, string>))).toEqual(["Sample"]);
  });
});

describe("an admin", () => {
  const close = (station: { _id: unknown }, closed: boolean) =>
    call(setStationClosed, { params: { stationId: String(station._id) }, body: { closed } });
  const report = async (station: { _id: unknown }) =>
    call(createStationCheckIn, {
      user: await makeUser(),
      params: { stationId: String(station._id) },
      body: { outcome: "BROKEN", ...JAKARTA },
    });
  const reload = async (station: { _id: unknown }) =>
    (await Station.findById(station._id).lean())!;

  // The next import would put it back the way it was.
  it("cannot change a real station, or delete it", async () => {
    const station = await makeRealStation({ name: "Real" });
    const body = { stationId: String(station._id), name: "Other" };
    const refused = {
      status: 409,
      body: { message: "This station comes from Open Charge Map. Correct it there." },
    };

    expect(await call(updateStation, { body })).toEqual(refused);
    expect(await call(deleteStation, { body })).toEqual(refused);
    expect(await reload(station)).toEqual(station.toObject());
  });

  it("can close one, and open it again", async () => {
    const station = await makeRealStation();
    await report(station);
    await near();

    expect(await close(station, true)).toMatchObject({
      status: 200,
      body: { station: { status: "OFFLINE", closedByAdmin: true } },
    });
    expect((await near())[0].status).toBe("OFFLINE");

    expect(await close(station, false)).toMatchObject({ status: 200 });
    const [listed] = await near();
    // That dealt with the report, the same as at a sample.
    expect(listed).toMatchObject({ status: "UNKNOWN", reportedBroken: false });
    expect(await reload(station)).not.toHaveProperty("closedByAdmin");
    expect((await reload(station)).reopenedAt).toBeInstanceOf(Date);
  });

  it("cannot open one that is out of order according to Open Charge Map", async () => {
    const station = await makeRealStation({
      status: "OFFLINE",
      source: { id: 1, verifiedAt: new Date(), closed: true },
    });
    await close(station, false);
    expect((await reload(station)).status).toBe("OFFLINE");
  });

  it("closes a sample with its form, and not this way", async () => {
    const sample = await makeStation();
    expect(await close(sample, true)).toMatchObject({ status: 404 });
    expect((await reload(sample)).status).toBe("AVAILABLE");
  });

  describe("looking for what is wrong", () => {
    const found = async () => (await call(getStationIssues, {})).body.stations;

    it("sees a real station that drivers report, until the reports are old", async () => {
      const station = await makeRealStation({ name: "Real" });
      await report(station);
      expect(await found()).toMatchObject([
        { name: "Real", real: true, closed: false, issues: [{ kind: "reportedBroken" }] },
      ]);
    });

    // There is no other way back to it, except by looking for it on the map.
    it("still sees it when it is closed, after everything else", async () => {
      const station = await makeRealStation({ name: "Real" });
      await report(station);
      await close(station, true);
      await makeStation({ name: "Sample", pricing: { currency: "IDR", perKwh: 1 } });

      const stations = await found();
      expect(names(stations)).toEqual(["Sample", "Real"]);
      expect(stations[0]).not.toHaveProperty("real");
      expect(stations[1]).toMatchObject({ real: true, closed: true });
    });

    // Nobody here can correct any of these.
    it("does not see what only Open Charge Map can correct", async () => {
      const odd = {
        name: "Twin",
        connectors: [{ type: "CCS2", powerKW: 2100, ports: 1 }],
        status: "UNKNOWN",
      };
      await makeRealStation({ ...odd, address: "Jl. Nyata 1" });
      await makeRealStation({ ...odd, address: "Jl. Nyata 2" });
      await makeRealStation({ status: "OFFLINE", location: undefined });
      const { _id } = await makeRealStation({
        source: { id: 1, verifiedAt: new Date(), gone: true },
      });
      await report({ _id });
      expect(await found()).toEqual([]);
    });

    // Everything about a sample is looked at. Of a real one only what drivers say.
    it("counts the samples as looked through, not the real ones", async () => {
      await makeStation();
      await makeRealStation();
      const { checked } = (await call(getStationIssues, {})).body;
      expect(checked).toBe(1);
    });

    it("does not take a sample for the twin of a real station", async () => {
      await makeRealStation({ name: "Same name" });
      await makeStation({ name: "Same name", location: { type: "Point", coordinates: [106.8, -6.2] } });
      expect(await found()).toEqual([]);
    });
  });
});

// Reading all of them again is about a megabyte.
it("are only read again after a report when it was about one of them", async () => {
  const [sample, real] = [await makeStation(), await makeRealStation()];
  const list = realStations();
  await recomputeStationTrust(String(sample._id));
  expect(realStations()).toBe(list);

  await recomputeStationTrust(String(real._id));
  expect(realStations()).not.toBe(list);
});

describe("the parts that keep the samples going", () => {
  it("have no port counts to put right at a real station", async () => {
    await makeRealStation();
    expect(await repairStationPorts()).toBe(0);
  });

  it("do not let the example driver have charged at a real one", async () => {
    config.enableDemoData = true;
    await makeRealStation();
    const sample = await makeStation();

    await ensureDemoData();
    const charged = await ChargingHistory.distinct("station");
    expect(charged.map(String)).toEqual([String(sample._id)]);
  });
});

it("a sample still has nothing that says it is real", async () => {
  const { _id } = await makeStation();
  expect((await Station.findById(_id))?.source).toBeUndefined();
});
