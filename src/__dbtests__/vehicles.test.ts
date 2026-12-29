import mongoose, { Types } from "mongoose";

import {
  addNewVehicle,
  deleteVehicle,
  getVehicles,
  setActiveVehicle,
  updateVehicle,
} from "../controllers/vehicle-controllers";
import User from "../models/user";
import Vehicle from "../models/vehicle";
import {
  clearChargingStatusForUserVehicles,
  setVehicleChargingStatus,
  updateVehicleBatteryPercentage,
} from "../services/charging-ticket/persistence";
import { call, makeUser, makeVehicle, useTestDatabase } from "./helpers";

useTestDatabase();

const NEW_CAR = { name: "Car", connector_type: ["CCS2"], min_power: 7 };

const withCars = async (count: number) => {
  const user = await makeUser();
  const cars = [];
  for (let i = 0; i < count; i += 1) {
    cars.push(await makeVehicle(user._id, { active: i === 0 }));
  }
  await User.updateOne({ _id: user._id }, { $set: { vehicles: cars.map((car) => car._id) } });
  return { user, cars };
};
const carsOf = async (id: Types.ObjectId) =>
  (await User.findById(id).lean())?.vehicles.map(String);

/** Changes the account in a transaction that takes a moment, as ending a charge does. */
const changeSlowly = async (id: Types.ObjectId) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  const ticket = new Types.ObjectId();
  await User.updateOne({ _id: id }, { $push: { tickets: ticket } }, { session });
  const done = new Promise((resolve) => setTimeout(resolve, 60))
    .then(() => session.commitTransaction())
    .then(() => session.endSession());
  return { ticket, done };
};

const THREE_DAYS_AGO = new Date(Date.now() - 3 * 24 * 3_600_000);

describe("what is in the battery", () => {
  const known = { batteryPercent: 63, lastBatteryUpdatedAt: THREE_DAYS_AGO };

  // Every car lost 5% each ten minutes, also that of a real driver. After three hours it
  // was "empty", and the app offered to look for a station.
  it("stays what was last known, with when that was", async () => {
    const user = await makeUser();
    const car = await makeVehicle(user._id, { ...known, active: true });
    await User.updateOne({ _id: user._id }, { $set: { vehicles: [car._id] } });

    const { body } = await call(getVehicles, { user });
    expect(body.vehicles[0]).toMatchObject(known);
    expect(await Vehicle.findById(car._id).lean()).toMatchObject(known);
  });

  it("is not newer because the car was chosen, or charges", async () => {
    const user = await makeUser();
    const car = await makeVehicle(user._id, { ...known, active: false });
    await call(setActiveVehicle, { user, body: { vehicleId: String(car._id) } });
    await setVehicleChargingStatus(String(car._id), "CHARGING");
    await clearChargingStatusForUserVehicles(String(user._id));

    expect(await Vehicle.findById(car._id).lean()).toMatchObject({
      ...known,
      active: true,
      chargingStatus: "IDLE",
    });
  });

  it.each([
    ["starting a charge", updateVehicleBatteryPercentage],
    [
      "changing the car",
      async (car: Types.ObjectId, batteryPercent: number) => {
        const user = (await Vehicle.findById(car).lean())!.owner;
        const body = { vehicleId: String(car), batteryPercent };
        await call(updateVehicle, { user: { _id: user }, body });
      },
    ],
  ])("is of now when somebody says it, %s", async (_how, say) => {
    const car = await makeVehicle((await makeUser())._id, known);
    await say(car._id, 40);

    const now = await Vehicle.findById(car._id).lean();
    expect(now).toMatchObject({ batteryPercent: 40, batteryStatus: "MEDIUM" });
    expect(Date.now() - Number(now?.lastBatteryUpdatedAt)).toBeLessThan(60_000);
  });

  it("stays as old as it was when something else about the car changes", async () => {
    const user = await makeUser();
    const car = await makeVehicle(user._id, known);
    await call(updateVehicle, { user, body: { vehicleId: String(car._id), name: "Other" } });
    expect(await Vehicle.findById(car._id).lean()).toMatchObject({ ...known, name: "Other" });
  });

  it("can be said of a new car, and is unknown when it is not", async () => {
    const user = await makeUser();
    const add = async (body: object) => {
      const { body: answer } = await call(addNewVehicle, { user, body: { ...NEW_CAR, ...body } });
      return Vehicle.findById(answer.vehicle.id).lean();
    };
    expect(await add({ batteryPercent: 15 })).toMatchObject({
      batteryPercent: 15,
      batteryStatus: "CRITICAL",
    });
    expect((await add({}))?.batteryPercent).toBeUndefined();
  });
});

describe("while something else changes the account", () => {
  it.each([
    ["deleting a car", deleteVehicle, (car: string) => ({ vehicleId: car }), 200],
    ["adding a car", addNewVehicle, () => NEW_CAR, 201],
  ] as const)("%s still works", async (_what, handler, body, expected) => {
    const { user, cars } = await withCars(2);
    const { ticket, done } = await changeSlowly(user._id);

    const answer = await call(handler, { user, body: body(cars[1].id) });
    await done;

    expect(answer).toMatchObject({ status: expected });
    const now = await User.findById(user._id).lean();
    expect(now?.tickets.map(String)).toEqual([String(ticket)]);
    expect(now?.vehicles).toHaveLength(expected === 201 ? 3 : 1);
    expect(await Vehicle.countDocuments()).toBe(expected === 201 ? 3 : 1);
  });

  it("choosing another car still works", async () => {
    const { user, cars } = await withCars(2);
    const session = await mongoose.startSession();
    session.startTransaction();
    await Vehicle.updateOne({ _id: cars[0]._id }, { $set: { batteryPercent: 55 } }, { session });
    const done = new Promise((resolve) => setTimeout(resolve, 60))
      .then(() => session.commitTransaction())
      .then(() => session.endSession());

    const answer = await call(setActiveVehicle, { user, body: { vehicleId: cars[1].id } });
    await done;

    expect(answer).toMatchObject({ status: 200, body: { vehicle: { active: true } } });
    expect(await Vehicle.findById(cars[0]._id).lean()).toMatchObject({
      active: false,
      batteryPercent: 55,
    });
  });
});

it("keeps to three cars, also when they are added at the same moment", async () => {
  const user = await makeUser();
  const answers = await Promise.all(
    Array.from({ length: 6 }, () => call(addNewVehicle, { user, body: NEW_CAR })),
  );
  expect(answers.map(({ status }) => status).sort()).toEqual([201, 201, 201, 422, 422, 422]);
  expect(await Vehicle.countDocuments({ owner: user._id })).toBe(3);
  expect(await carsOf(user._id)).toHaveLength(3);
});

it("leaves one car active when two are chosen at the same moment", async () => {
  const { user, cars } = await withCars(3);
  const answers = await Promise.all(
    [cars[1], cars[2]].map((car) =>
      call(setActiveVehicle, { user, body: { vehicleId: car.id } }),
    ),
  );
  expect(answers.map(({ status }) => status)).toEqual([200, 200]);
  expect(await Vehicle.countDocuments({ owner: user._id, active: true })).toBe(1);
});

describe("a car", () => {
  it("is added with what is known about it", async () => {
    const user = await makeUser();
    const answer = await call(addNewVehicle, {
      user,
      body: { ...NEW_CAR, name: "Ioniq 5", batteryCapacity: 72.6 },
    });
    expect(answer.status).toBe(201);
    expect(await Vehicle.findById(answer.body.vehicle.id).lean()).toMatchObject({
      name: "Ioniq 5",
      connector_type: ["CCS2"],
      min_power: 7,
      batteryCapacity: 72.6,
      owner: user._id,
    });
    expect(await carsOf(user._id)).toEqual([answer.body.vehicle.id]);
  });

  it("is not added to an account that is gone", async () => {
    const user = await makeUser();
    await User.deleteOne({ _id: user._id });
    expect((await call(addNewVehicle, { user, body: NEW_CAR })).status).toBe(422);
    expect(await Vehicle.countDocuments()).toBe(0);
  });

  it("is changed only where the request says so", async () => {
    const { user, cars } = await withCars(1);
    const answer = await call(updateVehicle, {
      user,
      body: { vehicleId: cars[0].id, name: "Other name", batteryCapacity: 0 },
    });
    expect(answer).toMatchObject({ status: 200, body: { vehicle: { name: "Other name" } } });
    expect(await Vehicle.findById(cars[0]._id).lean()).toMatchObject({
      name: "Other name",
      batteryCapacity: 0,
      connector_type: ["CCS2", "Type2"],
      batteryPercent: 20,
    });
  });

  it("can stop being the active one", async () => {
    const { user, cars } = await withCars(1);
    const body = { vehicleId: cars[0].id, active: false };
    expect(await call(setActiveVehicle, { user, body })).toMatchObject({
      status: 200,
      body: { vehicle: { active: false } },
    });
  });

  it.each([
    ["changed", updateVehicle],
    ["chosen", setActiveVehicle],
    ["deleted", deleteVehicle],
  ] as const)("is not %s by somebody else, or when it is gone", async (_what, handler) => {
    const { cars } = await withCars(1);
    const stranger = await makeUser();
    const ask = async () =>
      (await call(handler, { user: stranger, body: { vehicleId: cars[0].id } })).status;

    expect(await ask()).toBe(403);
    expect(await Vehicle.countDocuments()).toBe(1);
    await Vehicle.deleteOne({ _id: cars[0]._id });
    expect(await ask()).toBe(404);
  });
});

// It answered 404, as if the page did not exist.
it("answers an empty list to somebody without cars", async () => {
  expect(await call(getVehicles, { user: await makeUser() })).toEqual({
    status: 200,
    body: { vehicles: [] },
  });
});
