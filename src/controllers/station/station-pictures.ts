import type { Request, Response } from "express";
import { validationResult } from "express-validator";
import { Types } from "mongoose";

import { asyncHandler } from "../../middleware/async-handler";
import HttpError from "../../models/http-error";
import type { StationPicture } from "../../models/station";
import { MOST_PICTURES, changePictures } from "../../services/station-pictures";
import { getPublicImagePathFromFile } from "../../utils/image-paths";

const invalid = () => new HttpError("Invalid inputs passed, please check your data.", 422);

/** Which photo a request is about. Throws when anything in it is not valid. */
const idsOf = (req: Request) => {
  if (!validationResult(req).isEmpty()) throw invalid();
  return req.params as { stationId: string; pictureId: string };
};

/**
 * The photo that came with a request, in both of its sizes: `picture` for the page of the
 * station, and `thumb` for lists. Null without one.
 */
export const uploadedPicture = ({ files }: Pick<Request, "files">): StationPicture | null => {
  const { picture = [], thumb = [] } = (files ?? {}) as Record<string, Express.Multer.File[]>;
  if (!picture.length && !thumb.length) return null;
  if (!picture.length || !thumb.length) throw invalid();
  return {
    _id: new Types.ObjectId(),
    path: getPublicImagePathFromFile(picture[0]),
    thumb: getPublicImagePathFromFile(thumb[0]),
  };
};

const answer = (pictures: StationPicture[]) => ({
  pictures: pictures.map(({ _id, path, thumb, label }) => ({
    id: String(_id),
    path,
    thumb,
    ...(label && { label }),
  })),
});

/**
 * Adds a photo to a station, after the ones it has
 *
 * @purpose For admins, at samples and at real stations. The first photo is the one in lists
 * @file picture and thumb, the same photo in two sizes
 * @body label (optional), such as "Basement B1"
 * @returns { pictures }, all that the station has now
 */
export const addPicture = asyncHandler(async (req: Request, res: Response) => {
  const { stationId } = idsOf(req);
  const picture = uploadedPicture(req);
  if (!picture) throw invalid();
  const { label } = req.body as { label?: string };
  const pictures = await changePictures(stationId, (now) => {
    if (now.length >= MOST_PICTURES) {
      throw new HttpError("This station has five photos already. Take one away first.", 409);
    }
    return [...now, { ...picture, ...(label && { label }) }];
  });
  res.status(201).json(answer(pictures));
});

/** Finds the photo that a request is about, among the ones there are. */
const pick = (pictures: StationPicture[], id: string) => {
  const one = pictures.find(({ _id }) => String(_id) === id);
  if (!one) throw new HttpError("This photo is not there any more.", 404);
  return { one, others: pictures.filter((picture) => picture !== one) };
};

/**
 * Makes a photo the first one, or changes its caption
 *
 * @body first (true), or label. An empty label takes it away
 * @returns { pictures }
 */
export const changePicture = asyncHandler(async (req: Request, res: Response) => {
  const { stationId, pictureId } = idsOf(req);
  const { first, label } = req.body as { first?: boolean; label?: string };
  const pictures = await changePictures(stationId, (now) => {
    const { one, others } = pick(now, pictureId);
    if (first) return [one, ...others];
    if (label === undefined) return now;
    const { label: _before, ...rest } = one;
    return now.map((picture) =>
      picture === one ? { ...rest, ...(label && { label }) } : picture
    );
  });
  res.json(answer(pictures));
});

/**
 * Takes a photo away, and deletes its files
 *
 * @returns { pictures }, the ones that are left
 */
export const deletePicture = asyncHandler(async (req: Request, res: Response) => {
  const { stationId, pictureId } = idsOf(req);
  res.json(answer(await changePictures(stationId, (now) => pick(now, pictureId).others)));
});
