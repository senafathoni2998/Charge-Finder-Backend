# Charge Finder Backend

A Node.js + TypeScript REST and WebSocket API for **Charge Finder** — an EV charging-station finder that lets drivers locate stations, run live charging sessions, reserve connector ports, review stations, and plan range-aware road trips.

## About the project

Charge Finder is split across two sibling repositories that live in the same parent folder and are developed together:

- **`Charge_Finder_Backend`** (this repo) — the Express 5 REST + WebSocket API, backed by MongoDB (Mongoose) with Redis-backed sessions and caching.
- **`Charge_Finder_Frontend`** — the React single-page app that consumes this API.

The frontend authenticates against this API using session cookies and subscribes to the charging-progress WebSocket for live session updates. See the `Charge_Finder_Frontend` folder for the client.

## Features

**Auth & accounts**
- Session-cookie authentication over Redis (`connect-redis`), with session regeneration on login/signup to prevent fixation. A session ends 30 days after it was last used (counted by the hour), that of an admin after one day, and all of them when the password changes.
- Passwords hashed with bcrypt (12 salt rounds). A JWT is also issued on login/signup for the client to hold, though server-side authorization is session-based.
- Role-based access (`user` / `admin`), with a dedicated admin-only signup and user-management surface.
- Multipart profile-image upload with MIME/size validation; replaced images are cleaned up on disk.

**Stations & charging**
- Two kinds of stations. The real ones in Indonesia come from [Open Charge Map](https://openchargemap.org) and are only here for information: where they are, who runs them, their connectors and price, and what drivers report. The samples are there to try buying a ticket, reserving and charging with, and do not exist.
- Public station discovery with geospatial proximity search (`$geoNear` over a 2dsphere index), distance sorting, and Redis-cached reads.
- Full simulated charging lifecycle — request ticket, start, live progress, complete, cancel — with atomic connector-port accounting to prevent overbooking.
- Server-driven progress: a 5-second timer advances each in-progress session, updates vehicle battery, auto-finalizes at 100%, and pushes updates over WebSocket.
- Station reviews (1–5 stars) gated on a completed charging session, with denormalized rating aggregates and admin moderation.

**Reservations, trips & vehicles**
- Connector-port reservations with booking-window rules, capacity/overlap enforcement, and availability lookups.
- Range-aware trip planner: finds the fastest route, driving and charging together, with stops based on battery, buffer, detour, connector, and power constraints (stateless plan or saved trip). Distances are estimates, a straight line times 1.4, unless `ROUTING_URL` names a server that knows the roads: then each part of the route is checked against the real distance, and the answer has the road to draw and the time to drive.
- Per-user vehicle garage (max 3) with active-vehicle selection. The battery level is what the driver last typed or a charge reached, with when that was.
- Charging history as an immutable, denormalized record of every finished session, with what was delivered and what it cost, and the total of a month.
- Prices per speed, and an optional service fee per session for fast and ultra fast charging. The fee is part of the ticket's price from the moment it is quoted.

**Platform**
- Zod-validated, fail-fast configuration.
- Custom Redis-backed per-route rate limiting (fail-open), with stricter limits on signing up, signing in and changing a password.
- Fail-closed CORS allowlist, hand-rolled security headers (nosniff, frame-deny, HSTS in prod), and 100 kB JSON body cap.
- Idempotent startup seeding (admin bootstrap, 14 sample stations, optional demo data).

## Tech Stack

| Area | Library / Version |
|---|---|
| Runtime | Node.js 24 LTS |
| Language | TypeScript `^6.0.3` |
| Web framework | Express `^5.3.0`, body-parser `^2.4.0` |
| Database | MongoDB via Mongoose `^9.13.1` |
| Sessions & cache | Redis (client `^6.4.0`), express-session `^1.19.0`, connect-redis `^10.0.0` |
| Realtime | ws `^8.23.1` |
| Auth | jsonwebtoken `^9.0.3`, bcryptjs `^3.0.3` |
| Validation | express-validator `^7.3.2`, zod `^4.6.7` |
| Uploads | multer `^2.5.0`, uuid `^14.0.3` |
| Logging | pino `^10.4.0` |
| Config | dotenv `^18.0.10` |
| Testing | Jest `^30.5.2`, ts-jest `^29.4.15` |
| Tooling | ts-node `^10.9.2`, nodemon `^3.1.14` |

## Architecture

The API follows a layered flow. Requests pass through global middleware (body parsing, security headers, static file serving, session, CORS, rate limiting, auth), then hit thin **routes** that delegate to **controllers**. Controllers validate input and orchestrate **services** that hold the domain logic; services read and write **Mongoose models** against MongoDB. Sessions and rate-limit counters live in Redis, which also fronts station reads via a short-TTL cache.

```
                         ┌─────────────────────────────────────────────┐
  HTTP / WS  ───────────▶│  Express app (src/app.ts)                    │
                         │  bodyParser → security headers → static      │
                         │  /uploads → session → CORS → rate limit      │
                         │  → auth/admin middleware                     │
                         └───────────────┬─────────────────────────────┘
                                         │
                Routes ──▶ Controllers ──▶ Services ──▶ Mongoose Models ──▶ MongoDB
              (src/routes)  (src/controllers) (src/services)  (src/models)
                                         │                         ▲
                                         │  sessions, rate-limit,  │
                                         └──────────  cache  ──────┘
                                                    Redis
                                         │
  ws(s)://…/ws/charging-progress ────────┘
  (src/realtime/charging-progress.ts) — session-authenticated;
  5s timer advances sessions + broadcasts progress/completed/cancelled
```

Authentication is **session-cookie based** (cookie name `sid`), and the WebSocket upgrade is authenticated by running the same session middleware against the upgrade request. Business invariants that MongoDB cannot express as constraints — reservation overlap/capacity, review eligibility, connector-port accounting, GeoJSON `location` sync — are enforced in controllers/services.

## Project Structure

```
src/
├── app.ts                 # Entry point: middleware wiring, route mounting, startup sequence
├── config.ts              # Zod-validated, fail-fast configuration loader
├── routes/                # Express routers (auth, admin, profile, vehicle, station, reservation, trip, place)
├── controllers/           # Request handlers
│   ├── station/           # Station reads, admin CRUD, reviews …
│   │   └── charging/      # request / start / progress / complete / cancel
│   └── vehicle/           # Vehicle read + mutations
├── services/              # Domain logic
│   ├── charging-ticket/   # Lifecycle, battery/duration/cost math, port accounting, finalize txn
│   ├── trip-planner-service.ts
│   ├── reservation-service.ts
│   ├── station-review-service.ts
│   ├── station-cache.ts
│   ├── real-stations.ts   # Stations that are really there: the list, and what they refuse
│   ├── open-charge-map.ts # Turns the export of Open Charge Map into data/spklu.json
│   ├── place-search.ts    # Places by name, addresses by place (Nominatim)
│   ├── password-reset.ts  # Links for a new password, sent with email.ts (Resend)
│   ├── vehicle-battery-service.ts
│   └── charging-history-service.ts
├── models/                # Mongoose schemas (Station, User, Vehicle, Reservation,
│                          #   StationReview, ChargingTicket, ChargingHistory, Trip) + HttpError
├── realtime/              # WebSocket charging-progress server + timers
├── middleware/            # auth, rate limiting, error handling, file upload, async wrapper
├── session/               # Redis client + express-session store
├── startup/               # Idempotent seeding (admin, stations, demo data) + seed data, and the
│                          #   5-minute sweep that ends stranded sessions and corrects port counts
├── scripts/               # One-off migrations and clean-ups
├── utils/                 # geo helpers, mongo-uri builder, image paths
└── types/                 # Ambient type augmentation (session shape, etc.)
data/spklu.json            # The real stations, one per line
```

## Getting Started

### Prerequisites

- Node.js 24 LTS (22.12+ also works)
- A MongoDB instance (or Atlas connection string)
- A Redis instance (defaults to `redis://localhost:6379`)

### Environment variables

Copy `.env-template` to `.env` and fill in real values. Generate strong secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

**Core & security**

| Name | Required? | Description | Default |
|---|---|---|---|
| `NODE_ENV` | No | Runtime mode; `production` enables secure cookies, HSTS, and proxy trust | `development` |
| `PORT` | No | HTTP listen port | `5000` |
| `SECRET_KEY` | **Yes** | JWT signing key | — |
| `SESSION_SECRET` | **Yes** | express-session signing secret | — |

**Database (MongoDB)**

| Name | Required? | Description | Default |
|---|---|---|---|
| `MONGODB_URI` | No | Full connection string; used verbatim if set | — |
| `DB_HOST` | Conditional | Mongo host (required if `MONGODB_URI` is unset) | — |
| `DB_USER` | Conditional | Mongo user (required if `MONGODB_URI` is unset) | — |
| `DB_PASSWORD` | Conditional | Mongo password (required if `MONGODB_URI` is unset) | — |
| `DB_NAME` | Conditional | Mongo database name (required if `MONGODB_URI` is unset) | — |

> If `MONGODB_URI` is not set, all four `DB_*` vars are required or the app throws. A `mongodb+srv://…?retryWrites=true&w=majority&appName=ChargeFinder` URI is built from them.

**Redis**

| Name | Required? | Description | Default |
|---|---|---|---|
| `REDIS_URL` | No | Redis connection URL (password may be embedded) | `redis://localhost:6379` |
| `REDIS_PASSWORD` | No | Redis password (if not embedded in `REDIS_URL`) | — |

**CORS**

| Name | Required? | Description | Default |
|---|---|---|---|
| `CORS_ORIGINS` | In production | Comma-separated addresses the app is served from. A browser on any other site can neither read answers nor make changes. List the API's own address too if the app is served from there | — |
| `CORS_ORIGIN` | No | Single additional allowed origin (appended) | — |

> `localhost`/`127.0.0.1` on ports `3000` and `5173` are always allowed for local dev.

**Rate limiting**

| Name | Required? | Description | Default |
|---|---|---|---|
| `RATE_LIMIT_WINDOW_MS` | No | General rate-limit window (ms) | `60000` |
| `RATE_LIMIT_MAX` | No | General max requests per window per route | `60` |
| `SIGNUP_RATE_LIMIT_WINDOW_MS` | No | Window (ms) for signups, login attempts, password changes and links for a new password | `3600000` |
| `SIGNUP_RATE_LIMIT_MAX` | No | Max signups per IP address, wrong passwords per account from one address, and password changes per account, per window. From all addresses together an account gets 20 times as many wrong passwords, and so does one IP address for all accounts together. Also the links for a new password per email address; one IP address can ask for 4 times as many | `5` |
| `TRUST_PROXY_HOPS` | No | How many proxies stand between the visitors and this server, not counting Cloudflare. The limits count by the address that follows from it | `1` |

**Place search** (used to plan trips and to add stations)

| Name | Required? | Description | Default |
|---|---|---|---|
| `NOMINATIM_USER_AGENT` | In production | Who is asking, for [Nominatim](https://operations.osmfoundation.org/policies/nominatim/): the name of the app and how to reach you | `ev-station-map` |
| `NOMINATIM_URL` | No | Another server that speaks the same language, such as your own | `https://nominatim.openstreetmap.org` |

> All searches together go out at one a second, and an answer is kept for a day. This is counted per process.

**Payments (optional, only in the test mode of Midtrans)**

| Name | Required? | Description | Default |
|---|---|---|---|
| `MIDTRANS_SERVER_KEY` | No | A server key of a [Midtrans](https://dashboard.sandbox.midtrans.com) sandbox account, made under Settings, Access Keys, which shows it only once. It needs these permissions: Snap Checkout *Write*, Core API *Read*, Cancel transaction *Write* and Refund transaction *Write*. Without a key paying for a ticket is a simulation | (empty) |

> With a key, somebody who buys a ticket is sent to a page of Midtrans, and the ticket works once it is paid. No real money moves: the app only talks to the sandbox, and there is no setting for the real thing. The page of Midtrans only offers a card, and the app shows [a card for testing](https://docs.midtrans.com/docs/testing-payment-on-sandbox) before it goes there. Do not add QRIS, wallets or bank transfers: a code of the sandbox can also be paid for real, and that money is lost. It needs `APP_URL` as well. In the Midtrans dashboard, set the *Payment Notification URL* to `https://<this server>/api/payments/midtrans`, and the *Finish*, *Unfinished* and *Error Redirect URL* to the address of the app. Set the key only once the app that people use can pay: an older one buys a ticket and then cannot use it. Without that it still works, but slower: the server also asks by itself, when somebody comes back from paying and every five minutes.
>
> The money goes back when a paid ticket is cancelled before use, its station is deleted, or the account is suspended or deleted. A charge that is stopped halfway still costs the ticket.

**Notifications (optional)**

| Name | Required? | Description | Default |
|---|---|---|---|
| `VAPID_PRIVATE_KEY` | No | Lets this server send notifications to browsers, also while the app is closed there. Make one with `openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '='`, and keep it: with another one nobody gets anything until they ask again. Without it there are none | (empty) |

> Used when a charge is done or reaches the level that somebody asked for, and when a port gets free at a sample station that was full. It needs `APP_URL` as well, to say who sends them. On an iPhone they only work when the app is on the home screen. The example account gets none, because everybody can sign in on it.

**Distances by road (optional)**

| Name | Required? | Description | Default |
|---|---|---|---|
| `ROUTING_URL` | No | A server with [OSRM](https://project-osrm.org), up to the part before `/route/v1`. Without it distances are estimates | (empty) |

> `https://routing.openstreetmap.de/routed-car` is free for everybody, under [conditions](https://www.fossgis.de/arbeitsgruppen/osm-server/nutzungsbedingungen/). The app keeps to one question a second and ten a minute, says who is asking (`NOMINATIM_USER_AGENT`), and shows the link to repair the map. **What is left to you: an email address on the page where people can reach you.** Where a trip starts and ends is sent to that server, without who is asking.

**Directions while driving (optional)**

| Name | Required? | Description | Default |
|---|---|---|---|
| `DIRECTIONS_URL` | No | A server with [Valhalla](https://valhalla.github.io/valhalla/), up to the part before `/route`. Without it the app shows no way of its own, only a link to Google Maps | (empty) |

> `https://valhalla1.openstreetmap.de` belongs to the same people as the server for distances, and has the same conditions: both share the ten questions a minute, or fifty in five minutes. The last twenty of those are for people with an account, so that guests who ask for directions leave some for the trip planner. A car that leaves its way asks again, at most four times in five minutes. Where somebody is and wants to go is sent to that server, without who is asking, and is not stored here for longer than ten minutes.

**Forgotten passwords** (an email with a link; without all three, nobody can ask for one)

| Name | Required? | Description | Default |
|---|---|---|---|
| `APP_URL` | For this | Address that people open the app at, such as `https://app.example.com`. The link leads there. The server does not start when it has no `https://` or `http://` | — |
| `EMAIL_API_KEY` | For this | API key of [Resend](https://resend.com/docs/api-reference/emails/send-email), which sends the email. Permission to send is enough | — |
| `EMAIL_FROM` | For this | Who the email is from, such as `ChargeFinder <hello@example.com>`. The domain has to be verified with Resend first | — |
| `EMAIL_API_URL` | No | Another server that takes the same requests | `https://api.resend.com/emails` |

> The answer is the same whether or not the email went out. When none arrives, look for `Sending an email failed` in the log, which says why.

**Signing in with Google** (a button next to signing in with a password; without all of these there is none)

| Name | Required? | Description | Default |
|---|---|---|---|
| `GOOGLE_CLIENT_ID` | For this | Of a client of the kind "Web application" that you make in the [Google Cloud Console](https://console.cloud.google.com/auth/clients). It has to know `<API_URL>/api/auth/google/callback` as a redirect URI. The server does not start when one of the others is missing | — |
| `GOOGLE_CLIENT_SECRET` | For this | The secret of that client | — |
| `API_URL` | For this | Where this server is reached from outside, such as `https://api.example.com` | — |
| `APP_URL` | For this | See above | — |
| `GOOGLE_URL` | No | Something on this computer that pretends to be Google, for trying it out | — |

> An address belongs to whoever reads its mailbox. When somebody comes back from Google with an address that has an account here already, they get that account, and the password that opened it before stops working unless the address was proven earlier. That only goes for mailboxes that [Google runs itself](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token), at `gmail.com` or for a company. For any other address they are asked to sign in with the password. Set up the email above as well: whoever came in with Google has no password, and can only get one with a link.

**Feature flags & defaults**

| Name | Required? | Description | Default |
|---|---|---|---|
| `DISABLE_SIGNUP` | No | `true` disables public signup (returns 503 before persisting) | `false` |
| `ENABLE_DEMO_DATA` | No | `true` seeds a demo user, vehicles, and history, and puts three demo stations near every visitor who would see an empty map, 300 at most. Not for production: they stay in the database | `false` |
| `BATTERY_CAPACITY_DEFAULT` | No | Default vehicle battery capacity (kWh) for backfills/defaults | — |

**Admin bootstrap** (read directly from the environment at startup)

| Name | Required? | Description | Default |
|---|---|---|---|
| `ADMIN_EMAIL` | For seeding | Bootstrap admin email; required to create/promote an admin | — |
| `ADMIN_PASSWORD` | For seeding | Bootstrap admin password | — |
| `ADMIN_NAME` | No | Admin display name | `Admin` |
| `ADMIN_REGION` | No | Admin region | `""` |

> On startup, if no admin exists and `ADMIN_EMAIL`/`ADMIN_PASSWORD` are set, a matching user is promoted or a new admin is created; otherwise admin seeding is skipped with a warning.

### Install

```bash
npm ci
```

### Run in development

```bash
npm run dev
```

Starts a live-reload server via `nodemon` + `ts-node` (no build step). On boot the app connects to Mongo and Redis, then runs admin bootstrap, station seeding, optional demo data, and vehicle-battery defaults before listening on `PORT`.

### Build & run in production

```bash
npm run build      # tsc → dist/
npm start          # node dist/app.js
```

## API Reference

Base URL: `http://<host>:<port>`. All application routes are under `/api`; uploaded images are served at `/uploads/images/*`.

**Auth legend** — `public`: reachable before auth · `auth`: requires a valid session · `admin`: requires an admin session · `owner`: caller must own the resource (or be admin).

### Health

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/health` | public | Liveness probe (no auth, no DB); returns `{ "status": "ok" }` |
| GET | `/ready` | public | Readiness probe: 200, or 503 while the database cannot be read, Redis is away or this server is shutting down; returns `{ status, draining, mongo, redis }`. Reads a row from the database, at most once a second |

### Auth — `/api/auth`

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/auth/login` | public | Verify credentials, regenerate session, return user + JWT; 403 if the account is suspended |
| POST | `/api/auth/signup` | public | Register a `user` (multipart, optional `image`); extra signup rate limit; 503 if signup disabled |
| POST | `/api/auth/admin/signup` | admin | Create a new **admin** account (no session/token issued) |
| POST | `/api/auth/logout` | public | Destroy session and clear the `sid` cookie |
| POST | `/api/auth/forgot-password` | public | Email a link for a new password to `email`, in `language` (`en` or `id`). 202 whether or not there is such an account; 503 unless email is set up |
| POST | `/api/auth/reset-password` | public | Set a new `password` with the `token` from that link, and sign in like `/login`. The link works once, for 1 hour, and until the password or the address changes; 422 after that, 403 if the account is suspended. Ends every other session of the account. When Google does not run the mailbox, it ends signing in with Google as well, unless this browser is signed in to the account |
| GET | `/api/auth/options` | public | Which ways in there are besides a password: `{ google }` |
| GET | `/api/auth/google` | public | For the browser itself: sends it to Google, to come back to `next` in the app. Leads to `/login?google=…` in the app when that is not possible |
| GET | `/api/auth/google/callback` | public | Where Google sends the browser back to. Signs in, making an account if there is none, and goes on to `/login/google` in the app |
| GET | `/api/auth/session` | public | Return `{ user, isLoggedIn }`, and a `message` when the account is suspended; a changed password ends every other session of the account; 503 if the account cannot be checked |

### Stations — `/api/stations`

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/stations` | public | List stations; with `lat`+`lng` uses proximity sort + `distanceKm`; adds `isChargingHere` when a session is present. `connectorTypes=CCS2,Type2` keeps the nearest ones with one of those plugs. Samples, unless `kind=real` asks for the stations that are really there: all of them within `radiusKm`, and `lat`+`lng` are required |
| GET | `/api/stations/:stationId` | public | Station detail (cached); session-aware. Only a real station has a `source`. It has no `availablePorts`, its `status` is `UNKNOWN` or `OFFLINE`, and `pricing.perKwh` is left out when nobody knows it |
| GET | `/api/stations/:stationId/reviews` | public | Paginated reviews + summary (`limit`, `offset`) |
| GET | `/api/stations/:stationId/check-ins` | public | What drivers found in the last 7 days: everybody once, without names, places or notes |
| POST | `/api/stations/add-station` | admin | Create a station. As multipart it can bring its first photo along, in two sizes: `picture` and `thumb` |
| PATCH | `/api/stations/update-station` | admin | Update a station. Real ones are refused (409), the same as in `delete-station`: they are corrected at Open Charge Map |
| PATCH | `/api/stations/:stationId/closed` | admin | Close a real station, or open it again, with `closed`. An import leaves it closed |
| POST | `/api/stations/:stationId/pictures` | admin | Add a photo, to a sample or a real station: multipart with `picture` (for the page), `thumb` (for lists) and optionally `label`. JPG or PNG, 500 KB each. Refused (409) when there are five |
| PATCH | `/api/stations/:stationId/pictures/:pictureId` | admin | Make it the first one (`first`), which is the one in lists, or change its `label` |
| DELETE | `/api/stations/:stationId/pictures/:pictureId` | admin | Take a photo away, with its files |
| DELETE | `/api/stations/delete-station` | admin | Delete a station and cancel the reservations there that are not over yet. Refused (409) while somebody is charging at it |
| POST | `/api/stations/request-ticket` | auth | Create a `REQUESTED` charging ticket with a fixed price. `ticketKwh` is required, and sold by the tenth. `expectedAmountIdr` is the price the caller was shown. Replaces the caller's unused ticket for this station. 409 when that is not the price any more, when the station is offline or has no usable price, while the caller is charging there, or when they hold a paid ticket for it. Always 409 at a real station, and so are a quote and a reservation. With `MIDTRANS_SERVER_KEY` the ticket has a `payment` with a `url` to pay it at, within 30 minutes. `GET /api/stations/:stationId/quote` says beforehand whether that is so (`payment`) |
| POST | `/api/stations/start-charging` | auth | Start charging on a ticket; ticket, port and car change in one transaction; broadcasts `started`. One running session per account (409). The connector must be on the car (422). Optional `batteryPercent` (0-100) is the starting level and is saved to the car. A session takes at least 30 seconds. 402 while the ticket is not paid |
| PATCH | `/api/stations/charging-progress` | auth | Recompute progress; auto-finalizes at 100%; broadcasts `progress`/`completed` |
| POST | `/api/stations/complete-charging` | auth | Finalize as `COMPLETED` once its time is up, 409 before that (or cancel at any time with `cancel:true`); broadcasts `completed` |
| POST | `/api/stations/cancel-ticket` | auth | Give up a ticket that was not used. What was paid for it goes back: `refund` is `DONE`, `PENDING` (it is tried again every few minutes) or `null` |
| POST | `/api/stations/cancel-charging` | auth | Cancel the active session; releases port; broadcasts `cancelled` |
| GET | `/api/stations/:stationId/active-ticket` | auth | Caller's current ticket for the station (or null) |
| POST | `/api/stations/:stationId/reviews` | auth + eligible | Create/update caller's review (must have a completed session here); 201 create / 200 update |
| GET | `/api/stations/:stationId/reviews/me` | auth | Caller's own review for the station |
| GET | `/api/stations/:stationId/watch` | auth | Whether the caller hears when a port is free here (`until`), and whether that is possible (`available`) |
| POST | `/api/stations/:stationId/watch` | auth | Tells the caller once, within three hours, when a port that fits their car is free. Only at a sample. Nothing is reserved |
| DELETE | `/api/stations/:stationId/watch` | auth | Not any more |
| DELETE | `/api/stations/:stationId/reviews` | auth | Delete caller's own review |
| DELETE | `/api/stations/:stationId/reviews/:reviewId` | admin | Moderate: delete any review and recompute rating |

### Reservations — `/api/reservations`

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/reservations/` | auth | Book a connector-port slot for a time window (201) |
| GET | `/api/reservations/availability` | auth | Remaining capacity `{ stationId, connectorType, startTime, endTime, ports, reserved, available }` for station+connector+window |
| GET | `/api/reservations/` | auth | Caller's reservations (`status?`, `upcoming?`) |
| GET | `/api/reservations/station/:stationId` | admin | All reservations for a station, including slot holders |
| GET | `/api/reservations/:reservationId` | owner | A single reservation |
| DELETE | `/api/reservations/:reservationId` | owner | Cancel a reservation (idempotent; frees the slot) |

### Trips — `/api/trips`

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/trips/plan` | auth | Compute a range-aware charging-stop plan (stateless). Avoids stations that drivers report as not working, and says so with the stop when there is no other way. Stops at samples, unless `kind` is `real` |
| POST | `/api/trips/` | auth | Compute and **save** a plan (feasible plans only; 201) |
| GET | `/api/trips/` | auth | Caller's saved trips, newest first |
| GET | `/api/trips/:tripId` | owner | A single saved trip |
| DELETE | `/api/trips/:tripId` | owner | Delete a saved trip |

### Places — `/api/places`

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/places/search` | auth | Places in Indonesia by name (`text`, `language`), at most five |
| POST | `/api/places/at` | auth | The address of a place (`lat`, `lng`, `language`), or `null` |

### Directions — `/api/directions`

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/directions` | public | How to drive somewhere (`from`, `to`, `heading`, `language`): distance, time, the line, and every step with what to say. 404 when there is no way, 503 when nobody can say |

### Payments — `/api/payments`

| Method | Path | Access | Description |
|---|---|---|---|
| POST | `/api/payments/midtrans` | public | For Midtrans, to say that something happened to an order (`order_id`). It is only a reason to ask Midtrans, whose own answer counts |

### Notifications — `/api/push`

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/api/push/key` | auth | The key that a browser needs to accept our messages, or `null` while there are none |
| POST | `/api/push/subscriptions` | auth | Sends them to this browser from now on: `endpoint` and `keys` as the browser gives them, and `language`. At most ten browsers per account, and each as long as somebody stays signed in there without opening the app |
| DELETE | `/api/push/subscriptions` | auth | Not any more (`endpoint`) |

### Vehicles — `/api/vehicles`

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/vehicles/add-vehicle` | auth | Register a vehicle (max 3 per user; 201). Optional `batteryPercent` (0-100) is what is in the battery now |
| PATCH | `/api/vehicles/update-vehicle` | owner | Update owned vehicle fields, `batteryPercent` included |
| PATCH | `/api/vehicles/set-active-vehicle` | owner | Set the active vehicle (deactivates others) |
| DELETE | `/api/vehicles/delete-vehicle` | owner | Delete an owned vehicle |
| GET | `/api/vehicles/:vehicleId` | owner | A single owned vehicle |
| GET | `/api/vehicles/` | auth | All vehicles owned by the caller |

### Profile — `/api/profile`

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/profile/` | auth | Current user's profile, without the password, and whether there is one: `hasPassword`. `hasGoogle` says whether signing in with Google leads to it |
| GET | `/api/profile/charging-history` | auth | Caller's charging sessions from the last 3 days. With `from` and `to` (ISO times, at most 32 days, `to` not included): the latest 100 that ended in that time, and `total` of all of them: `sessions`, `deliveredKwh`, `amountIdr`, and `unpriced`, the number of sessions from before prices were kept |
| PATCH | `/api/profile/update-password` | auth | Change password after verifying the current one |
| PATCH | `/api/profile/update-email` | auth | Change the address to sign in with (`email`, `currentPassword`). A Google account with the old address does not lead here any more. Shares its limit with the one above |
| PATCH | `/api/profile/update-profile` | auth | Update name/region/image (multipart) |
| GET | `/api/profile/export` | auth | A copy of everything that the app keeps about the caller, as JSON. Without the password and the keys of devices |
| POST | `/api/profile/delete-account` | auth | Deletes the account (`currentPassword`, or `email` for one without a password) and what belongs to it. Reviews and condition reports stay without a name. Not for admins. Shares its limit with changing the password |

### Admin — `/api/admin`

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/admin/station-issues` | admin | Stations with something that is probably wrong (reports, prices, ports, place), the worst first; at most 100, with how many there are |
| GET | `/api/admin/users` | admin | List all users (passwords excluded) |
| POST | `/api/admin/users` | admin | Create a user with a specified role (201) |
| PATCH | `/api/admin/users/:userId` | admin | Update a user (multipart; email uniqueness enforced). Suspending with `status` cancels their reservations that are not over yet |
| DELETE | `/api/admin/users/:userId` | admin | Delete a user with their vehicles, tickets, charging history, reservations and trips; returns the port of a running session. Reviews and condition reports stay without a name, and the reports without the reporter's position |

### WebSocket — charging progress

**Endpoint:** `ws(s)://<host>/ws/charging-progress?stationId=<id>`

Authenticated during the HTTP upgrade using the same session middleware; requires a valid session user **and** a `stationId` query param, otherwise the handshake is rejected (`401`, or `403` for a suspended account, `503` if the account cannot be checked). Each client is subscribed on the key `"<userId>:<stationId>"` and only receives its own ticket's updates for that station. The server does not act on inbound messages.

**Server → client messages** (JSON):

| `type` | Payload | Meaning |
|---|---|---|
| `initial` | `{ ticket }` | Sent on connect (`ticket` may be `null`) |
| `started` | `{ ticket }` | Charging began |
| `progress` | `{ ticket }` | Progress tick (includes `progressPercent`, `batteryPercentage`) |
| `completed` | `{ ticket: null, completedTicket }` | Session finalized |
| `cancelled` | `{ ticket: null, cancelledTicket }` | Session cancelled |

A server-side 5-second timer advances each in-progress ticket, persists progress, updates vehicle battery, and auto-finalizes at 100% — pushing updates even without further client action.

### Conventions

- **Connector types:** `CCS2`, `Type2`, `CHAdeMO`
- **Station status:** `AVAILABLE`, `BUSY`, `OFFLINE`
- **Charging speed:** `NORMAL`, `FAST`, `ULTRA_FAST`
- **Reservation status:** `ACTIVE`, `CANCELLED`
- **Validation errors** return `422` with `"Invalid inputs passed, please check your data."`; duplicate keys → `409`; invalid ids → `400`.

## Testing

Tests run on **Jest** with **ts-jest** (`testEnvironment: node`), executing TypeScript directly. There are **66** test files under `src/**/__tests__/`, spanning services (including `charging-ticket/`), controllers, routes, middleware, models, utils, startup, and realtime.

```bash
npm test          # run the full suite
npm run test:ci   # CI mode (--ci --runInBand, serial)
```

These replace the database with mocks. What depends on transactions and unique indexes (buying a ticket, starting and ending a session, deleting a user, the sweep) is tested against a real MongoDB, in `src/__dbtests__/`. It has to be a replica set, because a standalone server has no transactions:

```bash
TEST_MONGO_URI="mongodb://127.0.0.1:27017/?replicaSet=rs0" npm run test:db
```

Every test file makes a database of its own with a random name (`cf_test_...`) and drops it afterwards. Do not point it at a server that holds real data.

## Scripts

| Script | Command | Purpose |
|---|---|---|
| `dev` | `nodemon --exec ts-node --files src/app.ts` | Live-reload dev server (no build step) |
| `build` | `tsc -p tsconfig.build.json` | Compile TypeScript to `dist/` |
| `start` | `node dist/app.js` | Run compiled output (production) |
| `typecheck` | `tsc --noEmit` | Type-check only |
| `test` | `jest` | Run the test suite |
| `test:ci` | `jest --ci --runInBand` | CI mode, serial execution |
| `test:db` | `jest --config jest.db.config.js` | Tests against a real MongoDB replica set (needs `TEST_MONGO_URI`) |
| `backfill:battery-capacity` | `ts-node --files src/scripts/backfill-battery-capacity.ts` | One-off: set default vehicle battery capacity (arg or `BATTERY_CAPACITY_DEFAULT`; accepts a number or `'null'`) |
| `backfill:station-location` | `ts-node --files src/scripts/backfill-station-location.ts` | One-off: populate GeoJSON `location` on stations and sync the 2dsphere index |
| `clean:deleted-accounts` | `ts-node --files src/scripts/clean-deleted-accounts.ts` | One-off: delete what earlier versions left behind of deleted accounts. Only counts, unless called with `-- --delete`. Make a backup first |
| `stations:collect` | `ts-node --files src/scripts/collect-real-stations.ts` | Make `data/spklu.json` again from a newer [export](https://github.com/openchargemap/ocm-export) of Open Charge Map: `-- <its folder data> <its date>` |
| `stations:import` | `ts-node --files src/scripts/import-real-stations.ts` | Put the stations of that file on the map, or bring them up to date. Only counts, unless called with `-- --write`. Run it after every release with a new file. With `--remove` it takes them all away again: do that before going back to a version from before there were real stations, because that one would sell tickets there |

In the Docker image, which has no TypeScript, the same scripts are `node dist/scripts/<name>.js`.

## Deployment

The service ships as a multi-stage Docker image (`node:24-alpine`). The runtime stage sets `NODE_ENV=production` (secure cookies, HSTS, strict CORS), installs production dependencies only, runs the compiled output as the user `node`, exposes port `5000`, and defines a `/health` HEALTHCHECK.

**Build & run the image directly:**

```bash
docker build -t charge-finder-backend .
docker run --init --env-file .env -p 127.0.0.1:5000:5000 -v charge-finder-uploads:/app/uploads/images charge-finder-backend
```

**Local stack with Redis (dev):** `docker-compose.yml` builds the backend from source, loads `.env`, points `REDIS_URL` at the bundled `redis:7-alpine`, and maps `5000:5000`.

```bash
docker compose up --build
```

**Production stack:** `docker-compose.prod.yml` runs a prebuilt image instead of building (defaults to `charge-finder-backend:latest`, overridable via `DOCKER_IMAGE`).

```bash
DOCKER_IMAGE=<your-image>:<tag> docker compose -f docker-compose.prod.yml up -d
```

Uploaded photos live in the volume `uploads` and sessions in `redis-data`, so both survive a new version. `docker compose down -v` deletes them.

Let an uptime monitor watch `/ready`. `/health` stays 200 while the database or Redis is away, because starting the container again would not bring those back. When the login of the database was deleted and is back, do start it again: the connections that it still has go on being refused.

The port only listens on `127.0.0.1`. Something on the same machine has to add HTTPS, because the session cookie is `Secure`, and pass on `X-Forwarded-For` and `X-Forwarded-Proto`. With Caddy this is enough, WebSockets included:

```
api.example.com {
  reverse_proxy 127.0.0.1:5000
}
```

Set `TRUST_PROXY_HOPS` to the number of proxies in front of the server, which is `1` here. With too few, all visitors share one rate limit; with too many, anybody can pretend to come from another address.

Cloudflare does not count. The server knows which addresses Cloudflare calls from (`src/utils/cloudflare.ts`), and takes the visitor from the `CF-Connecting-IP` header that comes with those requests.

Any other CDN in front of Caddy does count, so set it to `2` there. Caddy then also has to know the CDN's address ranges. Without them it passes on where the CDN called from, not the visitor, and all visitors share one rate limit whatever `TRUST_PROXY_HOPS` says:

```
{
  servers {
    trusted_proxies static <the CDN's address ranges>
  }
}
```

### CI/CD

GitHub Actions provides two workflows:

- **Unit tests** — on pull requests and pushes to `main`: `npm ci` → `typecheck` → `build` → `test:ci` → `test:db` against a MongoDB container (Node 24).
- **Build & Push Docker Image** — on tags matching `v*`: builds and pushes `${DOCKERHUB_USERNAME}/charge-finder-backend` to Docker Hub (tagged with the release tag and `latest`), once the unit tests above have passed, using Buildx with GitHub Actions layer caching.

## License

ISC. The stations in `data/spklu.json` are from [Open Charge Map](https://openchargemap.org) and its contributors, under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Whoever shows them has to say so.
