import {
  ROAD_FACTOR,
  planTrip,
  deriveRangeKm,
  type PlanStation,
  type PlanParams,
} from "../trip-planner-service";

// Everything lies along the equator, and is given in km by road from the origin:
// eastwards, and how far north of that line.
const KM_PER_DEGREE = 111.195 * ROAD_FACTOR;
const place = (east: number, north = 0) => ({
  lat: north / KM_PER_DEGREE,
  lng: east / KM_PER_DEGREE,
});

const st = (
  id: string,
  east: number,
  opts: { north?: number; type?: string; powerKW?: number } = {}
): PlanStation => ({
  id,
  name: `S-${id}`,
  address: "addr",
  ...place(east, opts.north),
  connectors: [{ type: opts.type ?? "CCS2", powerKW: opts.powerKW ?? 100 }],
});

// 270 km can be driven before the first stop, and 210 km after each one.
const baseParams = (over: Partial<PlanParams> = {}): PlanParams => ({
  origin: place(0),
  destination: place(1000),
  fullRangeKm: 300,
  efficiencyKwhPer100Km: 18,
  startBatteryPercent: 100,
  bufferPercent: 10,
  chargeToPercent: 80,
  allowedConnectorTypes: [],
  minPowerKW: 0,
  maxDetourKm: 25,
  ...over,
});
const stopsOf = (over: Partial<PlanParams>, stations: PlanStation[]) => {
  const plan = planTrip(baseParams(over), stations);
  return plan.feasible ? plan.stops.map((stop) => stop.station.id) : plan.reason;
};

describe("deriveRangeKm", () => {
  it("derives km from usable capacity and consumption", () => {
    expect(deriveRangeKm(60, 18)).toBeCloseTo(333.33, 1); // 60 kWh / 18 per 100km
  });
  it("returns null for unusable inputs", () => {
    expect(deriveRangeKm(0, 18)).toBeNull();
    expect(deriveRangeKm(60, 0)).toBeNull();
    expect(deriveRangeKm(-5, 18)).toBeNull();
    expect(deriveRangeKm(NaN, 18)).toBeNull();
  });
});

describe("planTrip — trivial + direct", () => {
  it("is feasible with no stops for a same-point trip", () => {
    const plan = planTrip(baseParams({ destination: place(0) }), []);
    expect(plan.feasible).toBe(true);
    expect(plan.totalStops).toBe(0);
    expect(plan.directDistanceKm).toBe(0);
  });

  it("is feasible with no stops when the destination is within range", () => {
    const plan = planTrip(baseParams({ destination: place(150) }), [st("a", 100)]);
    expect(plan.feasible).toBe(true);
    expect(plan.totalStops).toBe(0);
    expect(plan.legs).toHaveLength(1);
    expect(plan.legs[0].to.label).toBe("destination");
  });

  // In a straight line it is always shorter than what somebody drives, so the battery
  // would be empty before the next stop.
  it("counts with roads, which are longer than a straight line", () => {
    const plan = planTrip(
      baseParams({ origin: { lat: 0, lng: 0 }, destination: { lat: 0, lng: 1 } }),
      []
    );
    expect(plan.directDistanceKm).toBeCloseTo(111.19 * 1.4, 1);
    expect(plan.totalDistanceKm).toBeCloseTo(111.19 * 1.4, 1);
  });
});

describe("planTrip — multi-stop routing", () => {
  it("chains reachable stops to a distant destination", () => {
    const plan = planTrip(baseParams(), [
      st("e", 890),
      st("c", 560),
      st("a", 220),
      st("d", 730),
      st("b", 390),
    ]);
    expect(plan.feasible).toBe(true);
    expect(plan.totalStops).toBe(5);
    expect(plan.stops.map((s) => s.station.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(plan.stops.map((s) => Math.round(s.cumulativeKm))).toEqual([
      220, 390, 560, 730, 890,
    ]);
    expect(plan.totalDistanceKm).toBeCloseTo(1000, 0);
    expect(plan.legs).toHaveLength(6); // 5 stops + final leg
    expect(plan.legs.map(({ from, to }) => [from.label, to.label])).toEqual([
      ["origin", "S-a"],
      ["S-a", "S-b"],
      ["S-b", "S-c"],
      ["S-c", "S-d"],
      ["S-d", "S-e"],
      ["S-e", "destination"],
    ]);
    // Every stop departs at the charge target and arrives with a sane battery %.
    for (const stop of plan.stops) {
      expect(stop.departBatteryPercent).toBe(80);
      expect(stop.arrivalBatteryPercent).toBeGreaterThan(0);
      expect(stop.arrivalBatteryPercent).toBeLessThanOrEqual(100);
    }
  });

  // Half a kilometre further used to win, and cost two hours.
  it("prefers the station that charges faster", () => {
    expect(
      stopsOf({ destination: place(330) }, [
        st("fast", 200, { powerKW: 200 }),
        st("slow", 200.5, { powerKW: 22 }),
      ])
    ).toEqual(["fast"]);
  });

  it("does not drive an hour to save ten minutes", () => {
    expect(
      stopsOf({ destination: place(330), maxDetourKm: 100 }, [
        st("near", 200, { powerKW: 100 }),
        st("far", 200, { powerKW: 350, north: 80 }),
      ])
    ).toEqual(["near"]);
  });

  // There are chargers of 2,100 kW. No car here takes even a tenth of that.
  it("does not go out of its way for more power than a car can take", () => {
    const stations = [st("fast", 200), st("faster", 200, { north: 25, powerKW: 2100 })];
    stations[0].connectors[0].powerKW = 180;
    expect(stopsOf({ destination: place(400) }, stations)).toEqual(["fast"]);
  });

  it("does not stop more often than needed", () => {
    const everyTenKm = Array.from({ length: 32 }, (_, i) => st(`${i}`, 10 * i + 5));
    const plan = planTrip(baseParams({ destination: place(330) }), everyTenKm);
    expect(plan.totalStops).toBe(1);
  });

  // Only the five best looking stations were tried from each place.
  it("does not lose the route when stations are added", () => {
    const trip = { destination: place(620), maxDetourKm: 200 };
    const route = [st("y", 235), st("z", 440)];
    // Closer to the destination than y, but nothing can be reached from there.
    const deadEnds = [0, 1, 2, 3, 4, 5, 6].map((i) =>
      st(`x${i}`, 250 + i / 10, { north: 100 })
    );
    expect(stopsOf(trip, route)).toEqual(["y", "z"]);
    expect(stopsOf(trip, [...deadEnds, ...route])).toEqual(["y", "z"]);
  });

  // With an almost empty battery, that can be the only one within reach.
  it("goes back a little when the charger is behind", () => {
    expect(
      stopsOf({ startBatteryPercent: 20, destination: place(190) }, [st("back", -10)])
    ).toEqual(["back"]);
  });

  it("pins per-leg battery percentages", () => {
    const plan = planTrip(baseParams({ destination: place(330) }), [st("a", 222)]);
    expect(plan.feasible).toBe(true);
    expect(plan.totalStops).toBe(1);
    // 222 km on a 300 km range from 100%
    expect(plan.stops[0].arrivalBatteryPercent).toBeCloseTo(26, 1);
    expect(plan.stops[0].departBatteryPercent).toBe(80);
    // 108 km from 80%
    const finalLeg = plan.legs[plan.legs.length - 1];
    expect(finalLeg.arrivalBatteryPercent).toBeCloseTo(44, 1);
  });

  // It runs on the only thread there is, so everybody else waits for it. The limit is
  // far above what it takes, and far below what trying every order of stops would.
  it("is soon done with hundreds of stations, also when none of them leads there", () => {
    const everywhere = Array.from({ length: 500 }, (_, i) =>
      st(`${i}`, (i * 997) % 1700, { north: ((i * 31) % 400) - 200, powerKW: 22 + (i % 200) })
    );
    const started = performance.now();
    expect(stopsOf({ destination: place(2000), maxDetourKm: 200 }, everywhere)).toMatch(
      /no feasible route/i
    );
    expect(
      planTrip(baseParams({ destination: place(1800), maxDetourKm: 200 }), everywhere)
        .feasible
    ).toBe(true);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe("planTrip — station filters (single-stop reachable so feasibility flips)", () => {
  // The destination needs exactly one stop, so a single station makes the trip feasible
  // IFF it passes the filter. These tests fail if the guard is removed.
  const destination = place(330);

  it("excludes an incompatible connector type (and accepts a compatible one)", () => {
    const ccs2 = { destination, allowedConnectorTypes: ["CCS2"] };
    expect(planTrip(baseParams(ccs2), [st("a", 220, { type: "Type2" })]).feasible).toBe(false);
    expect(planTrip(baseParams(ccs2), [st("a", 220, { type: "CCS2" })]).feasible).toBe(true);
  });

  it("excludes stations below the minimum power (and accepts sufficient power)", () => {
    const fast = { destination, minPowerKW: 50 };
    expect(planTrip(baseParams(fast), [st("a", 220, { powerKW: 20 })]).feasible).toBe(false);
    expect(planTrip(baseParams(fast), [st("a", 220, { powerKW: 100 })]).feasible).toBe(true);
  });

  it("never waits at a plug without power", () => {
    expect(planTrip(baseParams({ destination }), [st("a", 220, { powerKW: 0 })]).feasible).toBe(
      false
    );
  });

  // How far it is off the straight line says little: no road follows that line, and on
  // a long way 60 km to the side are soon made up for.
  it("judges a stop by how much longer it makes the trip", () => {
    // With 240 km after a stop, how far it is does not rule either of them out.
    const trip = { destination: place(400), maxDetourKm: 25, chargeToPercent: 90 };
    const plan = planTrip(baseParams(trip), [st("a", 200, { north: 60 })]);
    expect(plan.feasible).toBe(true);
    expect(plan.stops[0].detourKm).toBeCloseTo(17.6, 1);

    expect(planTrip(baseParams(trip), [st("a", 200, { north: 75 })]).feasible).toBe(false);
  });
});

describe("planTrip — infeasibility", () => {
  it("fails with a 'no feasible route' reason when no station qualifies", () => {
    const plan = planTrip(baseParams(), []);
    expect(plan.feasible).toBe(false);
    expect(plan.reason).toMatch(/no feasible route/i);
  });

  it("fails when starting charge does not clear the reserve", () => {
    const plan = planTrip(
      baseParams({ startBatteryPercent: 5, destination: place(100) }),
      []
    );
    expect(plan.feasible).toBe(false);
    expect(plan.reason).toMatch(/reserve buffer/i);
  });

  it("fails when the charge target cannot clear the reserve enough to progress", () => {
    const plan = planTrip(
      baseParams({ fullRangeKm: 100, bufferPercent: 10, chargeToPercent: 10.5 }),
      [st("a", 50)]
    );
    expect(plan.feasible).toBe(false);
    expect(plan.reason).toMatch(/charge target/i);
  });
});
