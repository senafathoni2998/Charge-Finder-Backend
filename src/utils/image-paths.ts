import { promises as fs } from "fs";
import path from "path";

import { logger } from "../logger";

const IMAGE_UPLOAD_ROOT = path.join("uploads", "images");
const IMAGE_PUBLIC_ROOT = "uploads/images";

const getImageUploadDir = (date = new Date()) => {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return path.join(IMAGE_UPLOAD_ROOT, year, month);
};

const getPublicImagePathFromFile = (file: Express.Multer.File) => {
  const relativeDest = path.relative(IMAGE_UPLOAD_ROOT, file.destination);
  const destParts = relativeDest ? relativeDest.split(path.sep) : [];
  return path.posix.join(IMAGE_PUBLIC_ROOT, ...destParts, file.filename);
};

const normalizePublicPath = (imagePath: string) =>
  imagePath.replace(/\\/g, "/");

const isImagePublicPath = (imagePath: string) => {
  const normalizedPath = normalizePublicPath(imagePath);
  return (
    normalizedPath.startsWith(IMAGE_PUBLIC_ROOT) ||
    normalizedPath.startsWith(`/${IMAGE_PUBLIC_ROOT}`)
  );
};

const resolvePublicImagePath = (imagePath: string) => {
  const normalizedPath = normalizePublicPath(imagePath);
  const relativePath = normalizedPath.startsWith("/")
    ? normalizedPath.slice(1)
    : normalizedPath;
  return path.resolve(relativePath);
};

/**
 * Deletes a photo nobody uses any more. Never throws: what it belonged to has been
 * changed already, so "failed" would be wrong. Only the file would stay behind.
 */
const deleteImageFile = async (filePath: string) => {
  try {
    await fs.rm(filePath, { force: true });
  } catch (err) {
    logger.error({ err, filePath }, "Deleting a photo failed");
  }
};

const deletePublicImageFile = async (imagePath: string) => {
  if (isImagePublicPath(imagePath)) {
    await deleteImageFile(resolvePublicImagePath(imagePath));
  }
};

/** A photo as a data URL, or null when it is not there (any more). */
const readPublicImage = async (imagePath: string) => {
  if (!isImagePublicPath(imagePath)) return null;
  try {
    const type = path.extname(imagePath).slice(1).replace(/^jpg$/, "jpeg");
    const content = await fs.readFile(resolvePublicImagePath(imagePath));
    return `data:image/${type};base64,${content.toString("base64")}`;
  } catch (err) {
    logger.warn({ err }, "Reading a photo failed");
    return null;
  }
};

export {
  IMAGE_UPLOAD_ROOT,
  IMAGE_PUBLIC_ROOT,
  getImageUploadDir,
  getPublicImagePathFromFile,
  deleteImageFile,
  deletePublicImageFile,
  readPublicImage,
};
