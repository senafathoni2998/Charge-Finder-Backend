import { readdirSync } from "fs";
import path from "path";
import type { Router } from "express";

jest.mock("../../session/redis", () => ({ limiterClient: { isReady: false } }));
jest.mock("../../middleware/fileUpload", () => ({
  fileUpload: { single: () => jest.fn(), fields: () => jest.fn() },
}));

import { API_ADDRESSES } from "../../middleware/rateLimit";

// Where app.ts puts each file.
const MOUNTED_AT: Record<string, string> = {
  "admin-routes.ts": "/api/admin",
  "auth-routes.ts": "/api/auth",
  "directions-routes.ts": "/api/directions",
  "payment-routes.ts": "/api/payments",
  "place-routes.ts": "/api/places",
  "profile-routes.ts": "/api/profile",
  "push-routes.ts": "/api/push",
  "reservation-routes.ts": "/api/reservations",
  "station-routes.ts": "/api/stations",
  "trip-routes.ts": "/api/trips",
  "vehicle-routes.ts": "/api/vehicles",
};

const files = readdirSync(path.join(__dirname, "..")).filter((name) =>
  name.endsWith("-routes.ts"),
);

const addressesIn = (file: string) => {
  const router: Router = require(`../${file.replace(/\.ts$/, "")}`);
  return router.stack
    .map((layer) => layer.route?.path)
    .filter((address): address is string => typeof address === "string")
    .map((address) =>
      `${MOUNTED_AT[file]}${address}`.replace(/:\w+/g, ":id").replace(/\/$/, ""),
    );
};

// An address that the limiter does not know shares one count with everything that does
// not exist, so a new route has to be added there as well.
describe("the limiter knows every address", () => {
  it.each(files)("in %s", (file) => {
    expect(MOUNTED_AT).toHaveProperty([file]);

    const addresses = addressesIn(file);
    expect(addresses.length).toBeGreaterThan(0);
    expect(addresses.filter((address) => !API_ADDRESSES.has(address))).toEqual([]);
  });

  it("and none that no longer exists", () => {
    const real = new Set(files.flatMap(addressesIn));
    // These two are in app.ts itself.
    real.add("/api/stations/:id").add("/api/stations/:id/availability");
    real.add("/api/stations/:id/reviews");

    expect([...API_ADDRESSES].filter((address) => !real.has(address))).toEqual([]);
  });
});
