import mongoose from "mongoose";

import HttpError from "../models/http-error";
import Station, { type StationPicture } from "../models/station";
import { deletePublicImageFile } from "../utils/image-paths";
import { forgetRealStations } from "./real-stations";
import { invalidateStation } from "./station-cache";

export const MOST_PICTURES = 5;

/** For photos that no station has any more. */
export const deletePictureFiles = async (
  pictures: Pick<StationPicture, "path" | "thumb">[]
): Promise<void> => {
  await Promise.all(
    pictures.flatMap(({ path, thumb }) => [path, thumb]).map(deletePublicImageFile)
  );
};

/**
 * Changes the photos of a station, a sample or a real one, and answers those it has then.
 *
 * Two admins at the same moment cannot undo what the other one did: whoever comes second
 * starts over with what the first one left.
 */
export const changePictures = async (
  stationId: string,
  change: (pictures: StationPicture[]) => StationPicture[]
): Promise<StationPicture[]> => {
  const { before, after } = await mongoose.connection.transaction(async (session) => {
    const station = await Station.findById(stationId, { pictures: 1 })
      .session(session)
      .lean<{ pictures?: StationPicture[] }>();
    if (!station) throw new HttpError("Station not found.", 404);
    const now = station.pictures ?? [];
    const next = change(now);
    await Station.updateOne({ _id: stationId }, { $set: { pictures: next } }, { session });
    return { before: now, after: next };
  });

  const kept = new Set(after.map(({ path }) => path));
  await deletePictureFiles(before.filter(({ path }) => !kept.has(path)));
  forgetRealStations();
  await invalidateStation(stationId);
  return after;
};
