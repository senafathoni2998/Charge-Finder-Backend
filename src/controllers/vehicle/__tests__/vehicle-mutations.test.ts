import type { Request, Response } from "express";
import { check } from "express-validator";

import {
  addNewVehicle,
  deleteVehicle,
  setActiveVehicle,
  updateVehicle,
} from "../vehicle-mutations";

// What is refused before the database is asked. The rest is in __dbtests__/vehicles.test.ts.
const refusal = async (
  handler: typeof updateVehicle,
  req: { user?: { id: string }; body: Record<string, unknown> },
) => {
  const next = jest.fn();
  await handler(req as unknown as Request, {} as Response, next);
  return next.mock.calls[0][0].code;
};

const ALL = [
  ["adding", addNewVehicle],
  ["changing", updateVehicle],
  ["choosing", setActiveVehicle],
  ["deleting", deleteVehicle],
] as const;

it.each(ALL)("%s a car needs valid input", async (_what, handler) => {
  const req = { user: { id: "u1" }, body: { name: "" } };
  await check("name").notEmpty().run(req);
  expect(await refusal(handler, req)).toBe(422);
});

it.each(ALL)("%s a car needs somebody who is signed in", async (_what, handler) => {
  expect(await refusal(handler, { body: {} })).toBe(401);
});

it.each(ALL.slice(1))("%s a car in somebody else's name is refused", async (_what, handler) => {
  expect(await refusal(handler, { user: { id: "u1" }, body: { userId: "u2" } })).toBe(403);
});
