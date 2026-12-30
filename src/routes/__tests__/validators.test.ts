import { validationResult } from "express-validator";

// The real validators run here; only what comes after them is replaced.
const mockControllers = () => new Proxy({}, { get: () => jest.fn() });
jest.mock("../../controllers/admin-controllers", () => mockControllers());
jest.mock("../../controllers/auth-controllers", () => mockControllers());
jest.mock("../../controllers/reservation-controllers", () => mockControllers());
jest.mock("../../controllers/station-controllers", () => mockControllers());
jest.mock("../../controllers/trip-controllers", () => mockControllers());
jest.mock("../../controllers/vehicle-controllers", () => mockControllers());
jest.mock("../../middleware/authMiddleware", () => ({
  adminMiddleware: jest.fn(),
  authMiddleware: jest.fn(),
}));
jest.mock("../../middleware/fileUpload", () => ({
  fileUpload: { single: () => jest.fn(), fields: () => jest.fn() },
}));
jest.mock("../../middleware/rateLimit", () => ({
  createRateLimitMiddleware: () => jest.fn(),
}));

const ROUTERS = {
  admin: require("../admin-routes"),
  auth: require("../auth-routes"),
  reservations: require("../reservation-routes"),
  stations: require("../station-routes"),
  trips: require("../trip-routes"),
  vehicles: require("../vehicle-routes"),
};

const ID = "507f1f77bcf86cd799439011";

/** Runs every validator of one route, and answers whether this field is refused. */
const refuses = async (
  [method, router, path]: readonly [string, keyof typeof ROUTERS, string],
  field: string,
  value: unknown,
) => {
  const layer = ROUTERS[router].stack.find(
    (entry: any) =>
      entry.route?.path === path && entry.route.methods[method.toLowerCase()],
  );
  const [name, inner] = field.split(".");
  const sent = inner ? { [inner]: value } : value;
  const req = { body: value === undefined ? {} : { [name]: sent } };
  for (const { handle } of layer.route.stack) {
    if (typeof handle.run === "function") {
      await handle.run(req);
    }
  }
  return validationResult(req as never)
    .array()
    .some(
      (error) =>
        "path" in error &&
        (error.path === field || error.path.startsWith(`${field}[`)),
    );
};

const REQUIRED = [
  ["PATCH", "admin", "/users/:userId", "userId"],
  ["DELETE", "admin", "/users/:userId", "userId"],
  ["POST", "reservations", "/", "stationId"],
  ["GET", "reservations", "/availability", "stationId"],
  ["GET", "reservations", "/station/:stationId", "stationId"],
  ["GET", "reservations", "/:reservationId", "reservationId"],
  ["DELETE", "reservations", "/:reservationId", "reservationId"],
  ["PATCH", "stations", "/update-station", "stationId"],
  ["DELETE", "stations", "/delete-station", "stationId"],
  ["POST", "stations", "/request-ticket", "stationId"],
  ["POST", "stations", "/start-charging", "stationId"],
  ["PATCH", "stations", "/charging-progress", "stationId"],
  ["POST", "stations", "/complete-charging", "stationId"],
  ["POST", "stations", "/cancel-charging", "stationId"],
  ["GET", "stations", "/:stationId/active-ticket", "stationId"],
  ["GET", "stations", "/:stationId/quote", "stationId"],
  ["POST", "stations", "/:stationId/check-ins", "stationId"],
  ["POST", "stations", "/:stationId/reviews", "stationId"],
  ["GET", "stations", "/:stationId/reviews/me", "stationId"],
  ["DELETE", "stations", "/:stationId/reviews", "stationId"],
  ["DELETE", "stations", "/:stationId/reviews/:reviewId", "reviewId"],
  ["GET", "trips", "/:tripId", "tripId"],
  ["DELETE", "trips", "/:tripId", "tripId"],
  ["PATCH", "vehicles", "/update-vehicle", "vehicleId"],
  ["PATCH", "vehicles", "/set-active-vehicle", "vehicleId"],
  ["DELETE", "vehicles", "/delete-vehicle", "vehicleId"],
  ["GET", "vehicles", "/:vehicleId", "vehicleId"],
] as const;

const OPTIONAL = [
  ["POST", "reservations", "/", "vehicleId"],
  ["POST", "stations", "/request-ticket", "vehicleId"],
  ["POST", "stations", "/start-charging", "vehicleId"],
  ["POST", "trips", "/plan", "vehicleId"],
  ["POST", "trips", "/", "vehicleId"],
] as const;

describe("ids in requests", () => {
  describe.each([...REQUIRED, ...OPTIONAL])(
    "%s /%s%s, %s",
    (method, router, path, field) => {
      const route = [method, router, path] as const;

      // "Not empty" let an operator through, and the database read it as "any
      // station": a ticket was sold for a station nobody had picked.
      it.each([
        ["a database operator", { $ne: null }],
        // The validator looks inside a list, so a list of good ids passed too.
        ["a list with an id in it", [ID]],
        ["an empty list", []],
        ["a word", "abc"],
        // Twelve characters are an id to Mongoose, but never one of ours.
        ["twelve letters", "abcdefghijkl"],
        ["nothing between the quotes", ""],
      ])("refuses %s", async (_what, value) => {
        expect(await refuses(route, field, value)).toBe(true);
      });

      it("accepts an id", async () => {
        expect(await refuses(route, field, ID)).toBe(false);
      });
    },
  );

  it.each(REQUIRED)("%s /%s%s needs %s", async (method, router, path, field) => {
    expect(await refuses([method, router, path], field, undefined)).toBe(true);
  });

  it.each(OPTIONAL)("%s /%s%s works without %s", async (method, router, path, field) => {
    expect(await refuses([method, router, path], field, undefined)).toBe(false);
  });
});

describe("email addresses in requests", () => {
  describe.each([
    ["POST", "auth", "/login"],
    ["POST", "auth", "/signup"],
    ["POST", "auth", "/admin/signup"],
    ["POST", "admin", "/users"],
    ["PATCH", "admin", "/users/:userId"],
  ] as const)("%s /%s%s", (...route) => {
    // The database reads a list as "one of these", so someone could sign in with it
    // while the limit on guesses, which only knows text, did not count them.
    it.each([
      ["a list with an address in it", ["budi@example.com"]],
      ["a database operator", { $ne: null }],
      ["a word", "budi"],
    ])("refuses %s", async (_what, value) => {
      expect(await refuses(route, "email", value)).toBe(true);
    });

    it("accepts an address", async () => {
      expect(await refuses(route, "email", "budi@example.com")).toBe(false);
    });
  });

  it("does not need one to change something else about a user", async () => {
    expect(
      await refuses(["PATCH", "admin", "/users/:userId"], "email", undefined),
    ).toBe(false);
  });
});

describe("the battery level when starting to charge", () => {
  const start = ["POST", "stations", "/start-charging"] as const;

  it.each([-1, 101, "abc", "", { $gt: 0 }])("refuses %p", async (value) => {
    expect(await refuses(start, "batteryPercent", value)).toBe(true);
  });

  it.each([0, 100, 42, null, undefined])("accepts %p", async (value) => {
    expect(await refuses(start, "batteryPercent", value)).toBe(false);
  });
});

describe("the size of a ticket", () => {
  const buy = ["POST", "stations", "/request-ticket"] as const;

  // Without a size a ticket had no price, and filled any car to 100%.
  it.each([undefined, null, "", 0, 0.05, 500.1, -5, "abc", { $gt: 0 }])(
    "refuses %p",
    async (value) => {
      expect(await refuses(buy, "ticketKwh", value)).toBe(true);
    },
  );

  it.each([0.1, 20, 500, "12.5"])("accepts %p", async (value) => {
    expect(await refuses(buy, "ticketKwh", value)).toBe(false);
  });

  it.each(["abc", -1, 1.5])("does not take %p for the price agreed to", async (value) => {
    expect(await refuses(buy, "expectedAmountIdr", value)).toBe(true);
  });

  // An older page does not send it.
  it.each([undefined, 0, 50_000, "50000"])("takes a price of %p", async (value) => {
    expect(await refuses(buy, "expectedAmountIdr", value)).toBe(false);
  });
});

describe("cars in requests", () => {
  const ADD = ["POST", "vehicles", "/add-vehicle"] as const;
  const UPDATE = ["PATCH", "vehicles", "/update-vehicle"] as const;

  describe.each([ADD, UPDATE])("%s /%s%s", (...route) => {
    it.each([
      ["name", "", "nothing"],
      ["name", "   ", "only spaces"],
      ["name", ["Ioniq"], "a list"],
      ["connector_type", [], "no plugs"],
      ["connector_type", ["Tesla"], "a plug that no station here has"],
      ["connector_type", "CCS2", "one plug as text"],
      ["connector_type", [["CCS2"]], "a list in a list"],
      ["min_power", -1, "less than no power"],
      ["min_power", 1001, "more than any charger gives"],
      ["min_power", "fast", "a word"],
      ["min_power", [7], "a list"],
      ["batteryCapacity", -1, "less than nothing"],
      ["batteryCapacity", 100000, "a hundred thousand kWh"],
      ["batteryPercent", -1, "less than empty"],
      ["batteryPercent", 101, "more than full"],
      ["batteryPercent", null, "nothing"],
    ])("refuses %s %j, %s", async (field, value, _why) => {
      expect(await refuses(route, field, value)).toBe(true);
    });

    it.each([
      ["name", "Ioniq 5"],
      ["connector_type", ["CCS2", "Type2", "CHAdeMO"]],
      ["min_power", 0],
      ["min_power", 350],
      ["batteryCapacity", 72.6],
      // How the app says that it is not known any more.
      ["batteryCapacity", 0],
      ["batteryPercent", 0],
      ["batteryPercent", 62.5],
    ])("accepts %s %j", async (field, value) => {
      expect(await refuses(route, field, value)).toBe(false);
    });
  });

  it.each(["name", "connector_type", "min_power"])("needs %s for a new one", async (field) => {
    expect(await refuses(ADD, field, undefined)).toBe(true);
    expect(await refuses(UPDATE, field, undefined)).toBe(false);
  });
});

describe("the prices of a station that not every station has", () => {
  const PRICES = ["fastPerKwh", "ultraFastPerKwh", "fastServiceFee", "ultraFastServiceFee"];
  describe.each([
    ["POST", "stations", "/add-station"],
    ["PATCH", "stations", "/update-station"],
  ] as const)("%s /%s%s", (...route) => {
    it.each(PRICES)("%s is a number from 0 up, or nothing", async (price) => {
      const field = `pricing.${price}`;
      for (const value of [-1, "free", [25_000], {}, true]) {
        expect([value, await refuses(route, field, value)]).toEqual([value, true]);
      }
      for (const value of [0, 25_000, "25000", null, undefined]) {
        expect([value, await refuses(route, field, value)]).toEqual([value, false]);
      }
    });
  });
});

describe("what can be emptied", () => {
  it.each([
    [["PATCH", "admin", "/users/:userId"], "region", ""],
    [["PATCH", "stations", "/update-station"], "pricing.fastPerKwh", null],
    [["PATCH", "stations", "/update-station"], "pricing.ultraFastPerKwh", null],
  ] as const)("%j %s", async (route, field, value) => {
    expect(await refuses(route, field, value)).toBe(false);
  });
});

describe("the kind of stations for a trip", () => {
  const plan = ["POST", "trips", "/plan"] as const;

  // A list with "real" in it went through, and was then planned along samples.
  it.each(["demo", "", ["real"], { $ne: null }])("refuses %p", async (value) => {
    expect(await refuses(plan, "kind", value)).toBe(true);
  });

  // An older page does not send it.
  it.each(["real", "sample", undefined])("accepts %p", async (value) => {
    expect(await refuses(plan, "kind", value)).toBe(false);
  });
});
