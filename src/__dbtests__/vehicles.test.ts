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
import { refreshVehicleBatterySnapshots } from "../services/vehicle-battery-service";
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

// A parked car loses battery over time, which is worked out when the cars are listed.
// The list can be read just before a charge starts, and written just after.
it("does not undo a charge that has started since the cars were read", async () => {
  const user = await makeUser();
  const car = await makeVehicle(user._id, {
    batteryPercent: 80,
    lastBatteryUpdatedAt: new Date(Date.now() - 3_600_000),
  });
  const asRead = await Vehicle.findById(car._id).lean();
  const started = { batteryPercent: 35, chargingStatus: "CHARGING", lastBatteryUpdatedAt: new Date() };
  await Vehicle.updateOne({ _id: car._id }, { $set: started });

  await refreshVehicleBatterySnapshots([asRead as Record<string, unknown>]);

  expect(await Vehicle.findById(car._id).lean()).toMatchObject(started);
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
