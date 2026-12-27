import ChargingHistory from "../models/charging-history";
import ChargingTicket from "../models/charging-ticket";
import Station from "../models/station";
import { logger } from "../logger";
import { finalizeChargingTicket } from "../services/charging-ticket-service";
import { repairStationPorts, sweepCharging } from "../startup/charging-sweep";
import {
  connector,
  makeCharging,
  makeStation,
  makeTicket,
  portsOf,
  useTestDatabase,
} from "./helpers";

useTestDatabase();

describe("putting impossible port counts right", () => {
  it.each([
    ["more free than there are", [connector("CCS2", 5)], ["CCS2 4/4"]],
    ["fewer than none", [connector("CCS2", -1)], ["CCS2 0/4"]],
    // Taken on purpose in the demo data, or closed by an admin. It says nothing
    // about sessions, so it is left alone.
    ["some taken without a session", [connector("CCS2", 2)], ["CCS2 2/4"]],
    [
      "only one of two rows wrong",
      [connector("CCS2", 3, 2), connector("Type2", 1), connector("CCS2", 1, 2)],
      ["CCS2 2/2", "Type2 1/4", "CCS2 1/2"],
    ],
  ])("%s", async (_what, connectors, expected) => {
    const station = await makeStation({ connectors });

    await repairStationPorts();

    expect(await portsOf(station._id)).toEqual(expected);
  });

  it("counts the sessions that are running there", async () => {
    const station = await makeStation({
      connectors: [connector("CCS2", 2, 2), connector("CCS2", 2, 2), connector("Type2", 4)],
    });
    await makeCharging(station._id);
    await makeCharging(station._id);
    await makeCharging(station._id);
    // An admin saved the form while they were charging.
    await Station.updateOne(
      { _id: station._id },
      { "connectors.0.availablePorts": 2, "connectors.1.availablePorts": 2 },
    );

    expect(await repairStationPorts()).toBe(1);

    expect(await portsOf(station._id)).toEqual(["CCS2 0/2", "CCS2 1/2", "Type2 4/4"]);
  });

  it("leaves a station alone that is right already", async () => {
    const station = await makeStation({ lastUpdatedISO: "2026-01-01T00:00:00.000Z" });
    await makeCharging(station._id);

    expect(await repairStationPorts()).toBe(0);

    expect((await Station.findById(station._id).lean())?.lastUpdatedISO).toBe(
      "2026-01-01T00:00:00.000Z",
    );
  });
});

// The ports and the sessions are read one after the other. In between, and before the
// correction is written, people start and stop.
describe("putting port counts right while people charge", () => {
  afterEach(() => jest.restoreAllMocks());

  /** Lets something happen right after the next read of this kind. */
  const after = (
    model: { find: unknown; findById: unknown },
    method: "find" | "findById",
    event: () => Promise<unknown>,
  ) => {
    const read = (model[method] as (...args: unknown[]) => { exec: () => Promise<unknown> })
      .bind(model);
    jest.spyOn(model as never, method as never).mockImplementationOnce(((...args: unknown[]) => {
      const query = read(...args);
      const exec = query.exec.bind(query);
      query.exec = async () => {
        const found = await exec();
        await event();
        return found;
      };
      return query;
    }) as never);
  };

  it("does not take a port away from a station that is right", async () => {
    const station = await makeStation();
    await makeCharging(station._id);
    let other: Awaited<ReturnType<typeof makeCharging>>;
    after(Station, "findById", async () => {
      other = await makeCharging(station._id);
    });
    after(ChargingTicket, "find", () =>
      finalizeChargingTicket(other.ticket.id, other.user.id),
    );

    expect(await repairStationPorts()).toBe(0);

    expect((await portsOf(station._id))?.[0]).toBe("CCS2 3/4");
  });

  it("counts again when somebody starts just before it writes", async () => {
    const station = await makeStation({ connectors: [connector("CCS2", 5)] });
    after(ChargingTicket, "find", () => makeCharging(station._id));

    expect(await repairStationPorts()).toBe(1);

    expect(await portsOf(station._id)).toEqual(["CCS2 3/4"]);
  });
});

describe("the sweep", () => {
  const ONE_SESSION = "user_1";
  const hasIndex = async () => ONE_SESSION in (await ChargingTicket.collection.indexInformation());

  it("ends what is over, and gives the port back", async () => {
    const station = await makeStation();
    await makeCharging(station._id, { startedAt: new Date(0) });

    await sweepCharging();

    expect(await ChargingTicket.countDocuments()).toBe(0);
    expect(await ChargingHistory.find().lean()).toMatchObject([
      { outcome: "COMPLETED", batteryPercentage: 53 },
    ]);
    expect((await portsOf(station._id))?.[0]).toBe("CCS2 4/4");
  });

  // Accounts could have two sessions before, and with those the index is refused.
  it("makes the one-session rule as soon as nobody has two sessions left", async () => {
    await ChargingTicket.collection.dropIndex(ONE_SESSION);
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
    const station = await makeStation();
    const { user } = await makeCharging(station._id);
    const second = await makeTicket(user._id, station._id, {
      chargingStatus: "IN_PROGRESS",
      portReserved: true,
      startedAt: new Date(),
      chargingDurationMs: 300_000,
    });

    await sweepCharging();
    expect(await hasIndex()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2); // The index, and a port too many.

    await ChargingTicket.updateOne({ _id: second._id }, { startedAt: new Date(0) });
    await sweepCharging();
    expect(await hasIndex()).toBe(true);
    warn.mockRestore();
  });

  it("goes on when the ports cannot be checked", async () => {
    const error = jest.spyOn(logger, "error").mockImplementation(() => {});
    const find = jest.spyOn(Station, "find").mockImplementation(() => {
      throw new Error("mongo down");
    });

    await expect(sweepCharging()).resolves.toBeUndefined();

    expect(error).toHaveBeenCalled();
    find.mockRestore();
    error.mockRestore();
  });
});
