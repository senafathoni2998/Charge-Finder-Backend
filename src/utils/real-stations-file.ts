import fs from "fs";
import path from "path";
import type { RealStation } from "../services/open-charge-map";

/** Made by scripts/collect-real-stations.ts, and also a part of the Docker image. */
export const REAL_STATIONS_FILE = path.join(__dirname, "../../data/spklu.json");

export const readRealStations = (): RealStation[] =>
  JSON.parse(fs.readFileSync(REAL_STATIONS_FILE, "utf8")).stations;
