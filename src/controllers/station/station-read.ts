import { Request, Response, NextFunction } from "express";
import { validationResult } from "express-validator";
import mongoose from "mongoose";

import HttpError from "../../models/http-error";
import Station, {
  CONNECTOR_TYPES,
  SAMPLE_STATIONS,
  type ConnectorType,
} from "../../models/station";
import ChargingTicket from "../../models/charging-ticket";
import {
  findNearbyStations,
  MAX_NEARBY_RADIUS_KM,
} from "../../services/nearby-stations";
import { realStationsNear } from "../../services/real-stations";
import {
  getCachedJson,
  setCachedJson,
  stationByIdKey,
} from "../../services/station-cache";

/**
 * Normalizes query parameter values (handles arrays)
 * @param value Query parameter value that might be an array or single value
 * @returns First element if array, otherwise the value itself
 */
const normalizeQueryValue = (value: unknown) => {
  return Array.isArray(value) ? value[0] : value;
};

/**
 * Parses query parameter to number
 * @param value Query parameter value to parse
 * @returns Parsed number if valid, null otherwise
 */
const parseQueryNumber = (value: unknown) => {
  const normalized = normalizeQueryValue(value);
  if (typeof normalized !== "string" && typeof normalized !== "number") {
    return null;
  }

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

/** "CCS2,Type2" as a list. Empty when it was left out, null when it makes no sense. */
const parseConnectorTypes = (value: unknown): ConnectorType[] | null => {
  const text = normalizeQueryValue(value);
  if (text === undefined || text === "") return [];
  const types = String(text).split(",") as ConnectorType[];
  return types.every((type) => CONNECTOR_TYPES.includes(type)) ? types : null;
};

/**
 * Extracts station ID from various formats
 * @param snapshot Station object snapshot
 * @returns Station ID as string or null if not found
 */
const resolveStationId = (snapshot: Record<string, unknown>) => {
  const stationId = snapshot.id;
  if (typeof stationId === "string") {
    return stationId;
  }

  const rawId = snapshot._id;
  if (typeof rawId === "string") {
    return rawId;
  }

  if (
    rawId &&
    typeof (rawId as { toString?: () => string }).toString === "function"
  ) {
    return (rawId as { toString: () => string }).toString();
  }

  return null;
};

type StationPayload = Record<string, unknown> & {
  distanceKm?: number;
  isChargingHere: boolean;
};

// Upper bound on how many stations a response without a location may return.
const DEFAULT_LIST_LIMIT = 500;

// HTTP caching directives for the public station read endpoints. These let the
// browser, the PWA service worker, and any CDN reuse a recent response and
// revalidate it cheaply (Express attaches a weak ETag automatically) — which is
// what makes the frontend's offline "last-known stations" and fast repeat loads
// work without hammering the DB.
//
// A logged-in user's response carries per-user `isChargingHere` flags, so those
// responses are marked `private` and made to vary on the auth cookie: a shared
// cache must never hand one user's flags to another, and must not serve a cached
// anonymous response to a signed-in user (or vice versa).
const setStationReadCacheHeaders = (
  res: Response,
  personalized: boolean,
): void => {
  // Append (not overwrite) so the CORS layer's `Vary: Origin` is preserved.
  res.vary("Cookie");
  res.set(
    "Cache-Control",
    personalized
      ? "private, max-age=15, stale-while-revalidate=60"
      : "public, max-age=30, stale-while-revalidate=300",
  );
};

/**
 * Retrieves list of charging stations with optional location filtering
 *
 * @purpose Public endpoint to discover available charging stations
 * @authentication Optional - if authenticated, includes isChargingHere flag for active sessions
 * @locationFiltering Supports filtering by distance from user location
 * @query lat, lng (optional) - User coordinates for distance calculation
 * @query radiusKm (optional) - Maximum distance from user location
 * @query limit (optional) - Maximum number of stations to return
 * @query connectorTypes (optional) - Only stations with one of these, such as CCS2,Type2.
 *   Needs a location
 * @query kind (optional) - "real" for stations that are really there, all of them within
 *   the distance. Needs a location. Otherwise samples, to try charging with
 * @returns JSON response with array of stations, sorted by distance if location provided
 */
const getStations = async (
  req: Request & { user?: { id: string } },
  res: Response,
  next: NextFunction,
) => {
  const sessionUserId = req.user?.id;

  const userLat = parseQueryNumber(req.query.lat);
  const userLng = parseQueryNumber(req.query.lng);
  const radiusKm = parseQueryNumber(req.query.radiusKm);
  const limit = parseQueryNumber(req.query.limit);
  const connectorTypes = parseConnectorTypes(req.query.connectorTypes);
  const kind = normalizeQueryValue(req.query.kind) ?? "sample";

  if (
    (userLat !== null && userLng === null) ||
    (userLng !== null && userLat === null)
  ) {
    return next(
      new HttpError("Both lat and lng query params are required.", 422),
    );
  }

  const hasLocation = userLat !== null && userLng !== null;
  if (hasLocation) {
    if (userLat < -90 || userLat > 90 || userLng < -180 || userLng > 180) {
      return next(new HttpError("Invalid location coordinates.", 422));
    }
  }

  if (radiusKm !== null && radiusKm < 0) {
    return next(new HttpError("Invalid radiusKm value.", 422));
  }

  if (limit !== null && limit < 1) {
    return next(new HttpError("Invalid limit value.", 422));
  }

  if (!connectorTypes) {
    return next(new HttpError("Invalid connectorTypes value.", 422));
  }

  if (kind !== "real" && kind !== "sample") {
    return next(new HttpError("Invalid kind value.", 422));
  }

  if (kind === "real") {
    if (!hasLocation) {
      return next(
        new HttpError("Both lat and lng query params are required.", 422),
      );
    }
    let near;
    try {
      near = await realStationsNear(
        { lat: userLat, lng: userLng },
        Math.min(radiusKm ?? Infinity, MAX_NEARBY_RADIUS_KM),
        connectorTypes,
      );
    } catch (err) {
      return next(
        new HttpError("Fetching stations failed, please try again later.", 500, err),
      );
    }
    // The same for everybody: nobody charges at one of these with this app. But the
    // answer to somebody who is signed in can bring their cookie along.
    setStationReadCacheHeaders(res, Boolean(req.user));
    return res.json({
      stations: near
        .slice(0, Math.floor(limit ?? near.length))
        .map(({ _id, distanceKm, ...station }) => ({
          ...station,
          id: String(_id),
          distanceKm: Math.round(distanceKm * 100) / 100,
          isChargingHere: false,
        })),
    });
  }

  const chargingStationIds = new Set<string>();

  // If user is logged in, check which stations they're currently charging at
  if (sessionUserId) {
    try {
      const chargingTickets = await ChargingTicket.find(
        {
          user: sessionUserId,
          status: { $in: ["REQUESTED", "PAID"] },
          chargingStatus: "IN_PROGRESS",
        },
        { station: 1 },
      ).lean();

      for (const ticket of chargingTickets) {
        const stationId =
          ticket.station?.toString?.() ?? ticket.station?.id ?? ticket.station;
        if (stationId) {
          chargingStationIds.add(stationId.toString());
        }
      }
    } catch (err) {
      return next(
        new HttpError(
          "Fetching charging status failed, please try again later.",
          500,
          err,
        ),
      );
    }
  }

  let stationsPayload: StationPayload[];

  if (hasLocation) {
    let nearby;
    try {
      nearby = await findNearbyStations(
        { lat: userLat, lng: userLng },
        radiusKm,
        limit,
        connectorTypes,
      );
    } catch (err) {
      return next(
        new HttpError("Fetching stations failed, please try again later.", 500, err),
      );
    }
    stationsPayload = nearby.map(({ _id, distanceKm, ...station }) => {
      const id = String(_id);
      return {
        ...station,
        id,
        distanceKm: Math.round(distanceKm * 100) / 100,
        isChargingHere: chargingStationIds.has(id),
      };
    });

    // Always include stations where the user is actively charging, even if they
    // fall outside the search radius/limit.
    const presentIds = new Set(
      stationsPayload
        .map((s) => resolveStationId(s as Record<string, unknown>))
        .filter((id): id is string => Boolean(id)),
    );
    const missingChargingIds = [...chargingStationIds].filter(
      (id) => !presentIds.has(id),
    );
    if (missingChargingIds.length > 0) {
      try {
        const extraDocs = await Station.find({
          _id: { $in: missingChargingIds },
        });
        for (const station of extraDocs) {
          const snapshot = station.toObject({ getters: true }) as Record<
            string,
            unknown
          >;
          stationsPayload.push({ ...snapshot, isChargingHere: true });
        }
      } catch {
        // Non-fatal — still return the nearby stations we already have.
      }
    }
  } else {
    // No location provided — return a bounded list (no proximity sort).
    let stations;
    try {
      stations = await Station.find(SAMPLE_STATIONS, undefined, {
        limit: DEFAULT_LIST_LIMIT,
      });
    } catch (err) {
      return next(
        new HttpError("Fetching stations failed, please try again later.", 500, err),
      );
    }

    stationsPayload = stations.map((station) => {
      const stationSnapshot = station.toObject({ getters: true }) as Record<
        string,
        unknown
      >;
      const stationId = resolveStationId(stationSnapshot);
      return {
        ...stationSnapshot,
        isChargingHere: stationId ? chargingStationIds.has(stationId) : false,
      };
    });
  }

  setStationReadCacheHeaders(res, Boolean(sessionUserId));
  res.json({
    stations: stationsPayload,
  });
};

/**
 * Retrieves detailed information about a specific station
 *
 * @purpose Endpoint to fetch details of a single charging station by ID
 * @authentication Optional - if authenticated, includes isChargingHere flag
 * @validates Checks if station ID is a valid MongoDB ObjectId
 * @params stationId - Station ID from URL params
 * @returns JSON response with station details and charging status
 */
const getStationById = async (
  req: Request<{ stationId: string }> & { user?: { id: string } },
  res: Response,
  next: NextFunction,
) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422),
    );
  }

  const { stationId } = req.params;
  const sessionUserId = req.user?.id;

  if (!mongoose.Types.ObjectId.isValid(stationId)) {
    return next(new HttpError("Invalid station id.", 422));
  }

  // Station data (without the per-user isChargingHere flag) is cached by id.
  let stationData = await getCachedJson<Record<string, unknown>>(
    stationByIdKey(stationId),
  );
  if (!stationData) {
    let station;
    try {
      station = await Station.findById(stationId);
    } catch (err) {
      return next(
        new HttpError("Fetching station failed, please try again later.", 500, err),
      );
    }

    if (!station) {
      return next(new HttpError("Station not found.", 404));
    }

    stationData = station.toObject({ getters: true }) as Record<
      string,
      unknown
    >;
    await setCachedJson(stationByIdKey(stationId), stationData);
  }

  // Check if user is currently charging at this station
  let isChargingHere = false;
  if (sessionUserId) {
    try {
      const chargingTicket = await ChargingTicket.findOne(
        {
          user: sessionUserId,
          station: stationId,
          status: { $in: ["REQUESTED", "PAID"] },
          chargingStatus: "IN_PROGRESS",
        },
        { _id: 1 },
      ).lean();

      isChargingHere = Boolean(chargingTicket);
    } catch (err) {
      return next(
        new HttpError(
          "Fetching charging status failed, please try again later.",
          500,
          err,
        ),
      );
    }
  }

  setStationReadCacheHeaders(res, Boolean(sessionUserId));
  res.status(200).json({
    station: {
      ...stationData,
      isChargingHere,
    },
  });
};

/**
 * Returns just a station's live connector availability (free/occupied ports) and
 * status.
 *
 * @purpose Powers the client's live-availability polling on the station detail page.
 * @caching Intentionally UNCACHED — reads the current connector counts straight from
 *   the DB. availablePorts changes on every start/complete/cancel-charging via the
 *   atomic port accounting (services/charging-ticket/persistence.ts), and the
 *   charging flow does not invalidate the 30s station cache, so a cached read would
 *   lag. This lean, fields-projected read is cheap enough to poll.
 * @params stationId - Station ID from the URL.
 * @returns { availability: { stationId, status, lastUpdatedISO, connectors:[{type,powerKW,ports,availablePorts}] } }
 */
const getStationAvailability = async (
  req: Request<{ stationId: string }>,
  res: Response,
  next: NextFunction,
) => {
  const { stationId } = req.params;

  if (!mongoose.Types.ObjectId.isValid(stationId)) {
    return next(new HttpError("Invalid station id.", 422));
  }

  let station;
  try {
    station = await Station.findById(stationId, {
      status: 1,
      lastUpdatedISO: 1,
      connectors: 1,
    }).lean();
  } catch (err) {
    return next(
      new HttpError(
        "Fetching availability failed, please try again later.",
        500,
        err,
      ),
    );
  }

  if (!station) {
    return next(new HttpError("Station not found.", 404));
  }

  const connectors = Array.isArray(station.connectors)
    ? station.connectors.map((connector) => {
        const ports = Math.max(0, Number(connector.ports) || 0);
        // Nobody knows it of a real station, and 0 would say that it is full.
        if (connector.availablePorts == null) {
          return { type: connector.type, powerKW: connector.powerKW, ports };
        }
        // Clamp to [0, ports] so the availability API never reports a nonsensical
        // count (e.g. availablePorts > ports), which would make the client's
        // "in use = ports - availablePorts" go negative. This is defensive against
        // rare over-release on stations misconfigured with duplicate connector types.
        const availablePorts = Math.min(
          Math.max(0, Number(connector.availablePorts) || 0),
          ports,
        );
        return { type: connector.type, powerKW: connector.powerKW, ports, availablePorts };
      })
    : [];

  // Availability must never be served stale: it changes on every
  // start/complete/cancel-charging and the client polls it live. Opt out of every
  // cache (browser, SW, CDN) so a poll always reflects current connector counts.
  res.set("Cache-Control", "no-store");
  res.status(200).json({
    availability: {
      stationId: String(station._id),
      status: station.status,
      lastUpdatedISO: station.lastUpdatedISO,
      connectors,
    },
  });
};

export { getStations, getStationById, getStationAvailability };
