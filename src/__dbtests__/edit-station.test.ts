import { addStation, updateStation } from "../controllers/station-controllers";
import Station from "../models/station";
import {
  afterNextRead,
  call,
  connector,
  makeCharging,
  makeStation,
  portsOf,
  useTestDatabase,
} from "./helpers";

useTestDatabase();
afterEach(() => jest.restoreAllMocks());

const edit = (station: { id: string }, changes: Record<string, unknown>) =>
  call(updateStation, { body: { stationId: station.id, ...changes } });

describe("the free ports of a station that is being edited", () => {
  // The form was opened when all four were free, and then somebody plugged in.
  it("never count a port that somebody is charging at", async () => {
    const station = await makeStation({ connectors: [connector("CCS2", 4), connector("Type2", 4)] });
    await makeCharging(station._id);
    await makeCharging(station._id);

    const answer = await edit(station, {
      connectors: [connector("CCS2", 4), connector("Type2", 4)],
    });
    expect(answer.status).toBe(200);
    expect(await portsOf(station._id)).toEqual(["CCS2 2/4", "Type2 4/4"]);
  });

  it("can be fewer, for a port that is broken", async () => {
    const station = await makeStation({ connectors: [connector("CCS2", 4)] });
    await makeCharging(station._id);
    await edit(station, { connectors: [connector("CCS2", 1)] });
    expect(await portsOf(station._id)).toEqual(["CCS2 1/4"]);
  });

  it("follow the number of ports", async () => {
    const station = await makeStation({ connectors: [connector("CCS2", 4)] });
    await makeCharging(station._id);
    await edit(station, { connectors: [connector("CCS2", 2, 2)] });
    expect(await portsOf(station._id)).toEqual(["CCS2 1/2"]);
  });

  it("are right when somebody plugs in at that very moment", async () => {
    const station = await makeStation({ connectors: [connector("CCS2", 4)] });
    afterNextRead(Station, "findById", () => makeCharging(station._id));
    expect((await edit(station, { connectors: [connector("CCS2", 4)] })).status).toBe(200);
    expect(await portsOf(station._id)).toEqual(["CCS2 3/4"]);
  });

  it("are not touched by a change of something else", async () => {
    const station = await makeStation({ connectors: [connector("CCS2", 4)] });
    afterNextRead(Station, "findById", () => makeCharging(station._id));
    expect((await edit(station, { name: "Other name" })).status).toBe(200);
    expect(await portsOf(station._id)).toEqual(["CCS2 3/4"]);
  });
});

it("changes what the request names", async () => {
  const station = await makeStation();
  const changes = {
    name: "New name",
    lat: -7.25,
    lng: 112.75,
    address: "Jl. Baru 2",
    status: "BUSY",
    lastUpdatedISO: "2026-12-27T00:00:00.000Z",
    photos: [{ label: "Front", gradient: "linear-gradient(#fff,#000)" }],
    amenities: ["Cafe"],
    notes: "Behind the mosque",
  };
  const answer = await edit(station, changes);
  expect(answer).toMatchObject({ status: 200, body: { station: { id: station.id, ...changes } } });
  expect(await Station.findById(station._id).lean()).toMatchObject({
    ...changes,
    location: { type: "Point", coordinates: [112.75, -7.25] },
    pricing: { currency: "IDR", perKwh: 2500 },
  });
});

it("says so when the station is gone", async () => {
  const station = await makeStation();
  await Station.deleteOne({ _id: station._id });
  expect(await edit(station, { name: "New name" })).toEqual({
    status: 404,
    body: { message: "Station not found." },
  });
});

describe("a price that is taken away again", () => {
  const PRICING = {
    currency: "IDR",
    perKwh: 2500,
    fastPerKwh: 3000,
    ultraFastPerKwh: 4000,
    fastServiceFee: 25_000,
    ultraFastServiceFee: 57_000,
  };

  it("is forgotten, and the others stay", async () => {
    const station = await makeStation({ pricing: PRICING });
    await edit(station, {
      pricing: { currency: "IDR", perKwh: 2600, fastPerKwh: null, fastServiceFee: null },
    });
    expect((await Station.findById(station._id).lean())?.pricing).toEqual({
      currency: "IDR",
      perKwh: 2600,
      ultraFastPerKwh: 4000,
      ultraFastServiceFee: 57_000,
    });
  });
});

describe("a second station with the same name and address", () => {
  const message = "There is a station with this name at this address already.";

  it("is not added", async () => {
    const { _id, ...fields } = (await makeStation()).toObject();
    void _id;
    expect(await call(addStation, { body: fields })).toEqual({ status: 409, body: { message } });
  });

  it("does not come from an edit", async () => {
    const [one, other] = [await makeStation(), await makeStation()];
    expect(await edit(one, { name: other.name })).toEqual({ status: 409, body: { message } });
  });
});
