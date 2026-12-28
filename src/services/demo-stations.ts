import Station, { toGeoPoint } from "../models/station";
import { pointAt, type LatLng } from "../utils/geo";

/** Anybody can look at any place, so it has to end somewhere: at 100 places. */
export const MAX_DEMO_STATIONS = 300;

// One for each status that a station can have, all within sight of whoever they are for.
const DEMO_STATIONS = [
  { name: "Fast Charge Hub", status: "AVAILABLE", km: 0.4, bearing: 0 },
  { name: "EV Power Station", status: "BUSY", km: 0.8, bearing: 120 },
  { name: "Quick Charge Point", status: "OFFLINE", km: 1.2, bearing: 240 },
];

/**
 * Three stations around a place, so that nobody opens an empty map in demo mode.
 *
 * The same place always gets the same three. The database does not take two stations
 * with one name and address, and people do arrive at the same moment.
 */
export const addDemoStations = async (center: LatLng) => {
  const present = await Station.countDocuments({ address: /^Demo location / });
  if (present >= MAX_DEMO_STATIONS) return;

  await Station.bulkWrite(
    DEMO_STATIONS.map(({ name, status, km, bearing }, i) => {
      const { lat, lng } = pointAt(center, km, bearing);
      const availablePorts = status === "AVAILABLE" ? 2 : 0;

      return {
        updateOne: {
          filter: {
            // The app recognises a demo station by this name.
            name: `${name} (Demo · ${status})`,
            address: `Demo location ${i + 1} (${center.lat}, ${center.lng})`,
          },
          update: {
            $setOnInsert: {
              lat,
              lng,
              location: toGeoPoint(lat, lng),
              status,
              connectors: [
                { type: "CCS2", powerKW: 50, ports: 2, availablePorts },
                { type: "Type2", powerKW: 22, ports: 2, availablePorts },
              ],
              pricing: { currency: "IDR", perKwh: 2700 },
              amenities: ["Restroom", "Wi-Fi"],
              photos: [
                {
                  label: "Entrance",
                  gradient:
                    "linear-gradient(135deg, rgba(124,92,255,0.55), rgba(0,229,255,0.35))",
                },
              ],
              notes: "Demo station — shown so you can see each station status.",
              lastUpdatedISO: new Date().toISOString(),
            },
          },
          upsert: true,
        },
      };
    }),
  );
};
