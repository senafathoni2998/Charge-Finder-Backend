import {
  haversineKm,
  pointAt,
  sphereKm,
  toSphere,
  isValidLatLng,
} from "../geo";

// ~111.19 km per degree along the equator.
const KM_PER_DEG = 111.19;

describe("haversineKm", () => {
  it("is ~0 for identical points", () => {
    expect(haversineKm({ lat: 1, lng: 2 }, { lat: 1, lng: 2 })).toBeCloseTo(0, 6);
  });

  it("measures ~111 km per degree of latitude", () => {
    expect(haversineKm({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBeCloseTo(
      KM_PER_DEG,
      0
    );
  });

  it("measures ~111 km per degree of longitude at the equator", () => {
    expect(haversineKm({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })).toBeCloseTo(
      KM_PER_DEG,
      0
    );
  });

  it("is symmetric", () => {
    const a = { lat: -6.2, lng: 106.8 };
    const b = { lat: -6.9, lng: 107.6 };
    expect(haversineKm(a, b)).toBeCloseTo(haversineKm(b, a), 6);
  });
});

describe("sphereKm", () => {
  it.each([
    ["the same place", { lat: -6.2, lng: 106.8 }, { lat: -6.2, lng: 106.8 }],
    ["two metres apart", { lat: -6.2, lng: 106.8 }, { lat: -6.20001, lng: 106.80001 }],
    ["Jakarta and Surabaya", { lat: -6.2, lng: 106.85 }, { lat: -7.25, lng: 112.75 }],
    ["on both sides of the date line", { lat: -17, lng: 179.9 }, { lat: -17, lng: -179.9 }],
    ["opposite sides of the earth", { lat: 0, lng: 0 }, { lat: 0, lng: 180 }],
  ])("agrees with haversineKm for %s", (_what, a, b) => {
    expect(sphereKm(toSphere(a), toSphere(b))).toBeCloseTo(haversineKm(a, b), 6);
  });
});

describe("pointAt", () => {
  it.each([
    [{ lat: -6.2, lng: 106.82 }, 0],
    [{ lat: -6.2, lng: 106.82 }, 120],
    // Next to the date line, and at the pole, where adding degrees leaves the map.
    [{ lat: -17, lng: 179.999 }, 90],
    [{ lat: 90, lng: 0 }, 240],
  ])("is as far from %j as was asked, towards %i degrees", (from, bearing) => {
    const point = pointAt(from, 1.2, bearing);

    expect(isValidLatLng(point)).toBe(true);
    expect(haversineKm(from, point)).toBeCloseTo(1.2, 5);
  });

  it("goes north at 0 and east at 90 degrees", () => {
    expect(pointAt({ lat: 0, lng: 0 }, 111.195, 0).lat).toBeCloseTo(1, 3);
    expect(pointAt({ lat: 0, lng: 0 }, 111.195, 90).lng).toBeCloseTo(1, 3);
  });
});

describe("isValidLatLng", () => {
  it("accepts valid coordinates", () => {
    expect(isValidLatLng({ lat: -6.2, lng: 106.8 })).toBe(true);
    expect(isValidLatLng({ lat: 90, lng: -180 })).toBe(true);
  });

  it("rejects out-of-range or non-numeric coordinates", () => {
    expect(isValidLatLng({ lat: 91, lng: 0 })).toBe(false);
    expect(isValidLatLng({ lat: 0, lng: 181 })).toBe(false);
    expect(isValidLatLng({ lat: "0", lng: 0 })).toBe(false);
    expect(isValidLatLng(null)).toBe(false);
    expect(isValidLatLng({ lat: NaN, lng: 0 })).toBe(false);
  });
});
