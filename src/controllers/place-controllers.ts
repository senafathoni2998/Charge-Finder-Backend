import type { Request, Response } from "express";
import { validationResult } from "express-validator";

import { asyncHandler } from "../middleware/async-handler";
import HttpError from "../models/http-error";
import { findAddress, findPlaces, type Language } from "../services/place-search";

const languageOf = (req: Request): Language =>
  String(req.body.language).startsWith("en") ? "en" : "id";

const checkInputs = (req: Request) => {
  if (!validationResult(req).isEmpty()) {
    throw new HttpError("Invalid inputs passed, please check your data.", 422);
  }
};

/** Aborted when whoever asked is no longer there, as after a newer search. */
const leavingOf = (res: Response) => {
  const leaving = new AbortController();
  res.once("close", () => leaving.abort());
  return leaving.signal;
};

/**
 * Finds places in Indonesia by name.
 *
 * @authentication Required.
 * @body text, and optionally language ("en" or "id").
 * @returns { places: [{ lat, lng, label }] }, at most five.
 */
export const searchPlaces = asyncHandler(async (req: Request, res: Response) => {
  checkInputs(req);
  const places = await findPlaces(req.body.text, languageOf(req), leavingOf(res));
  res.json({ places });
});

/**
 * Finds the address of a place on the map.
 *
 * @authentication Required.
 * @body lat, lng, and optionally language ("en" or "id").
 * @returns { address }, null where there is none.
 */
export const getAddress = asyncHandler(async (req: Request, res: Response) => {
  checkInputs(req);
  const point = { lat: Number(req.body.lat), lng: Number(req.body.lng) };
  res.json({ address: await findAddress(point, languageOf(req), leavingOf(res)) });
});
