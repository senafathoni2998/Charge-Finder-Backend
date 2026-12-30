import { z } from "zod";

// Centralized, validated application configuration. Imported (transitively) only
// AFTER dotenv.config() runs in app.ts / the backfill scripts, so process.env is
// already populated. Validation runs once at import and fails fast with an
// aggregated, readable error if required configuration is missing or malformed.

const isTest = process.env.NODE_ENV === "test";

// Unit tests don't have real secrets; supply harmless defaults so importing config
// (transitively, via many modules) never throws. Real dev/prod still fail fast.
const envSource: NodeJS.ProcessEnv = isTest
  ? {
      SECRET_KEY: "test-secret-key",
      SESSION_SECRET: "test-session-secret",
      ...process.env,
    }
  : process.env;

const positiveInt = (fallback: number) =>
  z.coerce.number().int().positive().catch(fallback);

/** The address of a page or a server. Set to nothing it is not set. */
const optionalUrl = z.preprocess(
  (value) => value || undefined,
  z.url({ protocol: /^https?$/ }).optional(),
);

/** Something that pretends to be a service of others, for trying things out. */
const onThisComputer = optionalUrl.refine(
  (url) => !url || ["localhost", "127.0.0.1"].includes(new URL(url).hostname),
  "can only be on this computer",
);

const envSchema = z.object({
  NODE_ENV: z.string().optional(),
  PORT: positiveInt(5000),

  // Required secrets — the app must never run with these unset.
  SECRET_KEY: z.string().min(1, "SECRET_KEY is required (JWT signing key)"),
  SESSION_SECRET: z
    .string()
    .min(1, "SESSION_SECRET is required (session signing key)"),

  // Database — either MONGODB_URI or the DB_* set is required at connect time
  // (enforced in utils/mongo-uri.ts so non-DB tooling can still import config).
  MONGODB_URI: z.string().optional(),
  DB_USER: z.string().optional(),
  DB_PASSWORD: z.string().optional(),
  DB_HOST: z.string().optional(),
  DB_NAME: z.string().optional(),

  // Redis
  REDIS_URL: z.string().optional(),
  REDIS_PASSWORD: z.string().optional(),

  // CORS
  CORS_ORIGINS: z.string().optional(),
  CORS_ORIGIN: z.string().optional(),

  // How many proxies a request passes before it gets here. Left empty is not 0.
  TRUST_PROXY_HOPS: z
    .preprocess((value) => value || undefined, z.coerce.number().int().min(0))
    .catch(1),

  // Rate limiting
  RATE_LIMIT_WINDOW_MS: positiveInt(60_000),
  RATE_LIMIT_MAX: positiveInt(60),
  SIGNUP_RATE_LIMIT_WINDOW_MS: positiveInt(3_600_000),
  SIGNUP_RATE_LIMIT_MAX: positiveInt(5),

  // Place search
  NOMINATIM_URL: z.string().optional(),
  NOMINATIM_USER_AGENT: z.string().optional(),
  // Distances by road
  ROUTING_URL: optionalUrl,
  // How to drive somewhere, step by step
  DIRECTIONS_URL: optionalUrl,

  // Email with a link for a new password
  APP_URL: optionalUrl,
  EMAIL_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().optional(),
  EMAIL_API_URL: z.string().optional(),

  // Signing in with Google
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  // Where this server is reached from outside, for Google to send people back to
  API_URL: optionalUrl,
  // For trying it out without Google, with something that pretends on this computer.
  GOOGLE_URL: onThisComputer,

  // Payments, only in the test mode of Midtrans
  MIDTRANS_SERVER_KEY: z.string().optional(),
  // For trying it out without them, with something that pretends on this computer.
  MIDTRANS_URL: onThisComputer,

  // Notifications in the browser: 32 bytes as base64url, see the README for how to make one
  VAPID_PRIVATE_KEY: z.preprocess(
    (value) => value || undefined,
    z.string().regex(/^[\w-]{43}$/, "is not a key: see the README for how to make one").optional(),
  ),

  // Feature flags / misc
  DISABLE_SIGNUP: z.string().optional(),
  ENABLE_DEMO_DATA: z.string().optional(),
  RUN_MIGRATIONS: z.string().optional(),
  METRICS_TOKEN: z.string().optional(),
  BATTERY_CAPACITY_DEFAULT: z.string().optional(),
}).refine((env) => !env.MIDTRANS_SERVER_KEY || env.APP_URL, {
  path: ["APP_URL"],
  message: "is required with MIDTRANS_SERVER_KEY, to come back to after paying",
}).refine((env) => !env.VAPID_PRIVATE_KEY || env.APP_URL, {
  path: ["APP_URL"],
  message: "is required with VAPID_PRIVATE_KEY, to say who sends the notifications",
}).refine(
  (env) => !env.GOOGLE_CLIENT_ID || (env.GOOGLE_CLIENT_SECRET && env.APP_URL && env.API_URL),
  {
    path: ["GOOGLE_CLIENT_ID"],
    message: "needs GOOGLE_CLIENT_SECRET, APP_URL and API_URL as well",
  },
);

const parsed = envSchema.safeParse(envSource);
if (!parsed.success) {
  const issues = parsed.error.issues
    .map((i) => `  - ${i.path.join(".") || "(env)"}: ${i.message}`)
    .join("\n");
  throw new Error(`Invalid environment configuration:\n${issues}`);
}

const env = parsed.data;
const asBool = (value: string | undefined) => value === "true";

export const config = {
  nodeEnv: env.NODE_ENV ?? "development",
  isProduction: env.NODE_ENV === "production",
  isTest,
  port: env.PORT,

  jwtSecret: env.SECRET_KEY,
  sessionSecret: env.SESSION_SECRET,

  db: {
    uri: env.MONGODB_URI,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    host: env.DB_HOST,
    name: env.DB_NAME,
  },

  redis: {
    url: env.REDIS_URL || "redis://localhost:6379",
    password: env.REDIS_PASSWORD,
  },

  trustProxyHops: env.TRUST_PROXY_HOPS,

  // Origins from env (the app also allows localhost dev origins, added in app.ts).
  corsOrigins: [...(env.CORS_ORIGINS?.split(",") ?? []), env.CORS_ORIGIN ?? ""]
    .map((value) => value.trim())
    .filter(Boolean),

  rateLimit: {
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX,
    signupWindowMs: env.SIGNUP_RATE_LIMIT_WINDOW_MS,
    signupMax: env.SIGNUP_RATE_LIMIT_MAX,
  },

  nominatim: {
    url: env.NOMINATIM_URL || "https://nominatim.openstreetmap.org",
    userAgent: env.NOMINATIM_USER_AGENT || "ev-station-map",
  },
  // A server with OSRM, for distances by road. Without one they are estimates.
  routing: { url: env.ROUTING_URL?.replace(/\/+$/, "") },
  // A server with Valhalla, for directions while driving. Without one there are none.
  directions: { url: env.DIRECTIONS_URL?.replace(/\/+$/, "") },

  // Where people open the app, for the links in an email.
  appUrl: env.APP_URL,
  email: {
    url: env.EMAIL_API_URL || "https://api.resend.com/emails",
    key: env.EMAIL_API_KEY,
    from: env.EMAIL_FROM,
  },

  apiUrl: env.API_URL,
  google: {
    id: env.GOOGLE_CLIENT_ID || undefined,
    secret: env.GOOGLE_CLIENT_SECRET || undefined,
    signInUrl: env.GOOGLE_URL
      ? `${env.GOOGLE_URL}/auth`
      : "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: env.GOOGLE_URL
      ? `${env.GOOGLE_URL}/token`
      : "https://oauth2.googleapis.com/token",
  },

  // There is no setting for the real thing. A real key is refused at these addresses.
  midtrans: {
    serverKey: env.MIDTRANS_SERVER_KEY || undefined,
    snapUrl: env.MIDTRANS_URL ?? "https://app.sandbox.midtrans.com",
    apiUrl: env.MIDTRANS_URL ?? "https://api.sandbox.midtrans.com",
  },

  push: { privateKey: env.VAPID_PRIVATE_KEY },

  disableSignup: asBool(env.DISABLE_SIGNUP),
  // Seeding is a migration, not a boot step. It ran on every start, on every
  // replica, blocking listen — and outside development there is nothing to seed
  // after the first run. Defaults on in dev, off in production.
  metricsToken: env.METRICS_TOKEN,
  runMigrations: env.RUN_MIGRATIONS
    ? asBool(env.RUN_MIGRATIONS)
    : env.NODE_ENV !== "production",
  enableDemoData: asBool(env.ENABLE_DEMO_DATA),
  batteryCapacityDefault: env.BATTERY_CAPACITY_DEFAULT,
};

export type AppConfig = typeof config;
