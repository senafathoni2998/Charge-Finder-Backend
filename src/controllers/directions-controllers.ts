import type { Request, Response } from "express";
import { validationResult } from "express-validator";

import { asyncHandler } from "../middleware/async-handler";
import HttpError from "../models/http-error";
import { findDirections } from "../services/directions";
import { inIndonesia } from "../utils/geo";
import { languageOf } from "../utils/language";

/** Aborted when whoever asked is no longer there. */
const leavingOf = (res: Response) => {
  const leaving = new AbortController();
  res.once("close", () => leaving.abort());
  return leaving.signal;
};

const placeOf = ({ lat, lng }: { lat: number; lng: number }) => {
  if (!inIndonesia(lat, lng)) {
    throw new HttpError("Directions only work within Indonesia.", 422);
  }
  return { lat, lng };
};

/**
 * How to drive from one place to another, step by step.
 *
 * @authentication None: whoever can see a station may drive there.
 * @body from and to ({ lat, lng }), and optionally heading (degrees from the north, of a
 *   car that is driving) and language ("en" or "id").
 * @returns { directions }
 */
export const getDirections = asyncHandler(async (req: Request, res: Response) => {
  if (!validationResult(req).isEmpty()) {
    throw new HttpError("Invalid inputs passed, please check your data.", 422);
  }
  const { from, to, heading } = req.body;
  const found = await findDirections(
    {
      from: placeOf(from),
      to: placeOf(to),
      ...(heading !== undefined && { heading: Math.round(heading) % 360 }),
      language: languageOf(req),
    },
    leavingOf(res),
    !req.session?.user
  );
  if (found === "none") {
    throw new HttpError("There is no road or ferry between these places.", 404);
  }
  if (found === "far") {
    throw new HttpError("These places are too far apart for directions.", 404);
  }
  if (!found) throw new HttpError("Directions are not available right now.", 503);
  res.json({ directions: found });
});
