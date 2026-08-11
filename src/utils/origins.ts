import { config } from "../config";

// The single source of truth for "may this origin talk to us with credentials?".
//
// It lives here rather than inline in app.ts because two callers need it and only
// one of them is an Express middleware: the WebSocket upgrade handler is attached
// to the raw http.Server, so no Express middleware runs for it at all. Keeping one
// predicate is what stops the HTTP surface and the WS surface from drifting apart.

// Convenience origins for local development. Deliberately dropped in production:
// a page served from the victim's own machine is still a cross-site caller, so
// there is no reason for a deployed API to trust localhost.
const DEV_ORIGINS = [
  "http://localhost:3000",
  "http://localhost:5173",
  "http://127.0.0.1:3000",
  "http://127.0.0.1:5173",
];

export const allowedOrigins = (): string[] =>
  [...config.corsOrigins, ...(config.isProduction ? [] : DEV_ORIGINS)]
    .map((value) => value.trim())
    .filter(Boolean);

/**
 * Exact-match membership test — never a prefix or substring comparison, which is
 * how `https://chargefinder.id.evil.test` gets mistaken for an allowed origin.
 *
 * A missing Origin is rejected. Browsers always send one on a cross-origin fetch
 * and on every WebSocket handshake, so "absent" means a caller this API does not
 * serve.
 */
export const isAllowedOrigin = (
  origin: string | null | undefined,
): origin is string =>
  typeof origin === "string" &&
  origin.length > 0 &&
  allowedOrigins().includes(origin);
