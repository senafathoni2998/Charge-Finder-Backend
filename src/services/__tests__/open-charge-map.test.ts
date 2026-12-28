import { collectStations, type OcmPoint } from "../open-charge-map";

const OPERATORS = new Map([
  [1, "(Unknown Operator)"],
  [3664, "PLN (Indonesia)"],
  [3666, "Shell Recharge Indonesia"],
  [3926, "CHARGE+"],
]);

const CCS2 = 33;
const CHADEMO = 2;
const TYPE2 = 1036;
const TYPE2_SOCKET = 25;
const GBT = 1040;

const OPERATIONAL = 50;
const BROKEN = 100;

const plug = (type: number, powerKW: number | null, ports = 1, status = OPERATIONAL) => ({
  ConnectionTypeID: type,
  PowerKW: powerKW,
  Quantity: ports,
  StatusTypeID: status,
});

const point = (
  { AddressInfo, ...rest }: Partial<Omit<OcmPoint, "AddressInfo">> & {
    AddressInfo?: Partial<OcmPoint["AddressInfo"]>;
  } = {},
): OcmPoint => ({
  ID: 298368,
  DataProviderID: 1,
  OperatorID: 3664,
  UsageTypeID: 1,
  UsageCost: "IDR 2467/kWh",
  StatusTypeID: OPERATIONAL,
  SubmissionStatusTypeID: 200,
  DateLastVerified: "2026-05-28T01:44:00Z",
  Connections: [plug(CCS2, 60, 3)],
  ...rest,
  AddressInfo: {
    Title: "Rest Area KM 66 B Tol Surabaya - Malang",
    AddressLine1: "Rest Area KM 66 B Tol Surabaya - Malang",
    AddressLine2: "",
    Town: "Pasuruan",
    StateOrProvince: "Jawa Timur",
    Latitude: -7.743933730086667,
    Longitude: 112.71674039293868,
    ...AddressInfo,
  },
});

const collect = (...points: OcmPoint[]) => collectStations(points, OPERATORS);
const only = (...args: Parameters<typeof point>) => {
  const { stations } = collect(point(...args));
  expect(stations).toHaveLength(1);
  return stations[0];
};

describe("a station of Open Charge Map", () => {
  it("becomes one of ours", () => {
    expect(only({ Connections: [plug(CCS2, 60, 3), plug(TYPE2, 22, 3)] })).toEqual({
      id: 298368,
      verified: "2026-05-28",
      name: "Rest Area KM 66 B Tol Surabaya - Malang",
      address: "Pasuruan, Jawa Timur",
      lat: -7.743934,
      lng: 112.71674,
      operator: "PLN",
      connectors: [
        { type: "CCS2", powerKW: 60, ports: 3 },
        { type: "Type2", powerKW: 22, ports: 3 },
      ],
      perKwh: 2467,
    });
  });

  it.each([
    [
      { Title: " Pemda  Garut, ", AddressLine1: "Pemda Garut" },
      { name: "Pemda Garut", address: "Pasuruan, Jawa Timur" },
    ],
    [
      { Title: "PLN Posko Ciwidey", AddressLine1: "PLN Posko Ciwidey, ", AddressLine2: "Jl. Bhayangkara, Kabupaten Bandung, Jawa Barat 40972", Town: "Kabupaten Bandung", StateOrProvince: "Jawa Barat" },
      { name: "PLN Posko Ciwidey", address: "Jl. Bhayangkara, Kabupaten Bandung, Jawa Barat 40972" },
    ],
    [
      { Title: "Claim Center", AddressLine1: "Harmoni Plaza", AddressLine2: "Gambir, Jakarta Pusat", Town: "Jakarta", StateOrProvince: null },
      { name: "Claim Center", address: "Harmoni Plaza, Gambir, Jakarta Pusat" },
    ],
    [
      { Title: "PLN ULP Praya", AddressLine1: "PLN ULP Praya, Jl Jenderal Sudirman", Town: "Lombok Tengah", StateOrProvince: null },
      { name: "PLN ULP Praya", address: "Jl Jenderal Sudirman, Lombok Tengah" },
    ],
    // Only a part that says the same is left out.
    [
      { Title: "Hotel", AddressLine1: "Jl. Bali Raya 1", AddressLine2: null, Town: null, StateOrProvince: "Bali" },
      { name: "Hotel", address: "Jl. Bali Raya 1, Bali" },
    ],
  ])("has every part of its address once: %j", (AddressInfo, expected) => {
    expect(only({ AddressInfo })).toMatchObject(expected);
  });

  it("says where it is in numbers when nobody wrote down an address", () => {
    const { address } = only({
      AddressInfo: { Title: "PLN ULP Tandes", AddressLine1: "PLN ULP Tandes,", Town: null, StateOrProvince: null },
    });
    expect(address).toBe("-7.743934, 112.71674");
  });

  it.each([
    [3664, "PLN"],
    [3666, "Shell Recharge"],
    [3926, "Charge+"],
    [1, undefined],
    [99, undefined],
    [null, undefined],
  ])("belongs to operator %p, which is %p", (OperatorID, operator) => {
    expect(only({ OperatorID }).operator).toBe(operator);
  });
});

describe("its connectors", () => {
  it("are the ones that a car here can use", () => {
    expect(
      only({
        Connections: [
          plug(CCS2, 60),
          plug(TYPE2, 22),
          plug(TYPE2_SOCKET, 7),
          plug(CHADEMO, 50),
          plug(GBT, 120),
        ],
      }).connectors.map(({ type }) => type),
    ).toEqual(["CCS2", "Type2", "Type2", "CHAdeMO"]);
  });

  it("are counted together when they are the same", () => {
    expect(
      only({ Connections: [plug(CCS2, 60, 3), plug(CCS2, 120), plug(CCS2, 60, 2)] }).connectors,
    ).toEqual([
      { type: "CCS2", powerKW: 60, ports: 5 },
      { type: "CCS2", powerKW: 120, ports: 1 },
    ]);
  });

  it("leave out the ones without a known power", () => {
    expect(
      only({ Connections: [plug(CCS2, null), plug(CCS2, 0), plug(TYPE2, 22)] }).connectors,
    ).toEqual([{ type: "Type2", powerKW: 22, ports: 1 }]);
  });

  it("leave out the ones that are broken", () => {
    const station = only({ Connections: [plug(CCS2, 60, 1, BROKEN), plug(TYPE2, 22)] });
    expect(station.connectors).toEqual([{ type: "Type2", powerKW: 22, ports: 1 }]);
    expect(station.closed).toBeUndefined();
  });

  it("stay when all of them are broken, and then the station is closed", () => {
    expect(only({ Connections: [plug(CCS2, 60, 1, BROKEN)] })).toMatchObject({
      connectors: [{ type: "CCS2", powerKW: 60, ports: 1 }],
      closed: true,
    });
  });
});

describe("its price", () => {
  // All of these are in the data.
  it.each([
    ["IDR 2467/kWh ++", 2467],
    ["IDR2467/kWh", 2467],
    ["Rp.2467/kWh", 2467],
    ["Rp,2467/kWh", 2467],
    ["IDR 2,467", 2467],
    ["2466", 2466],
    ["IDR 2467/kWh + 11%Vat", 2467],
    ["IDR 2467/kWh + IDR 25000 + 11%Vat", 2467],
    ["IDR 2467/kWh + Parking IDR 50.000 (Weekend)", 2467],
    ["IDR 25000/Hour + IDR 2467/kWh", 2467],
    ["Rp 2.466,78/kWh", 2466.78],
  ])("is what %p says", (UsageCost, perKwh) => {
    expect(only({ UsageCost }).perKwh).toBe(perKwh);
  });

  it.each([
    [null],
    [""],
    ["Rp0/kWh"],
    ["IDR 246/kWh"],
    ["IDR 15000/HOUR"],
    ["Rp85000/30 minutes"],
    ["Rp 5000/jam"],
    // Two prices per kWh. Nothing says which of them somebody pays.
    ["IDR 2467/kWh + IDR 500/kWh"],
  ])("is not known from %p", (UsageCost) => {
    expect(only({ UsageCost })).not.toHaveProperty("perKwh");
  });
});

describe("a station that is not taken over", () => {
  it.each([
    // Everybody else who gave their data to Open Charge Map has a licence of their own.
    ["otherProvider", { DataProviderID: 18 }],
    ["unpublished", { SubmissionStatusTypeID: 1 }],
    ["private", { UsageTypeID: 6 }],
    ["notThere", { StatusTypeID: 150 }],
    ["notThere", { StatusTypeID: 200 }],
    ["abroad", { AddressInfo: { Latitude: 3.139, Longitude: 101.6869 } }],
    ["noPlug", { Connections: [plug(GBT, 120)] }],
    ["noPlug", { Connections: [] }],
  ] as const)("is counted as %s: %j", (reason, change) => {
    const { stations, skipped } = collect(point(change as Parameters<typeof point>[0]));
    expect(stations).toEqual([]);
    expect(skipped).toMatchObject({ [reason]: 1 });
    expect(Object.values(skipped).reduce((sum, n) => sum + n, 0)).toBe(1);
  });

  it.each([30, 100])("is not one that is out of order (%p), that one is closed", (StatusTypeID) => {
    expect(only({ StatusTypeID }).closed).toBe(true);
  });
});

describe("all of them together", () => {
  it("are in the order of their numbers, so that an update shows what changed", () => {
    const { stations } = collect(
      point({ ID: 3, AddressInfo: { Title: "C" } }),
      point({ ID: 1, AddressInfo: { Title: "A" } }),
      point({ ID: 2, AddressInfo: { Title: "B" } }),
    );
    expect(stations.map(({ id }) => id)).toEqual([1, 2, 3]);
  });

  // The database does not take two stations with one name and address.
  it("have one of each name and address, the one that was looked at last", () => {
    const { stations, merged } = collect(
      point({ ID: 1, DateLastVerified: "2024-01-01T00:00:00Z" }),
      point({ ID: 2, DateLastVerified: "2026-01-01T00:00:00Z" }),
      point({ ID: 3, DateLastVerified: "2025-01-01T00:00:00Z", AddressInfo: { Title: "REST AREA KM 66 B Tol Surabaya - Malang" } }),
    );
    expect(stations.map(({ id }) => id)).toEqual([2]);
    expect(merged).toBe(2);
  });

  // Two operators at one rest area, or two places in one large estate.
  it.each([
    ["another operator", { OperatorID: 3666 }],
    ["another place", { AddressInfo: { Latitude: -7.7539 } }],
  ])("keep a namesake of %s, with an address of its own", (_, change) => {
    const { stations, merged } = collect(point({ ID: 1 }), point({ ID: 2, ...change }));
    expect(stations.map(({ id }) => id)).toEqual([1, 2]);
    expect(stations[0].address).toBe("Pasuruan, Jawa Timur");
    expect(stations[1].address).toBe(
      `Pasuruan, Jawa Timur (${stations[1].lat}, ${stations[1].lng})`,
    );
    expect(merged).toBe(0);
  });
});
