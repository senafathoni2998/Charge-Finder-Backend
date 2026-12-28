import { getMyReservations } from "../controllers/reservation-controllers";
import { getMyTrips } from "../controllers/trip-controllers";
import Reservation from "../models/reservation";
import Trip from "../models/trip";
import { call, makeStation, makeUser, useTestDatabase } from "./helpers";

useTestDatabase();

// Nobody has this many, but saving one costs nothing and all of them went into one answer.
const MANY = 130;
const HOUR = 3_600_000;
const later = (hours: number) => new Date(Date.now() + hours * HOUR);
const numbers = (from: number, count: number, step: 1 | -1) =>
  Array.from({ length: count }, (_, i) => `${from + i * step}`);

it("lists the 100 latest trips", async () => {
  const user = await makeUser();
  const place = { lat: -6.2, lng: 106.8 };
  await Trip.insertMany(
    Array.from({ length: MANY }, (_, i) => ({
      user: user._id,
      name: `${i}`,
      origin: place,
      destination: place,
      fullRangeKm: 400,
      feasible: true,
      createdAt: later(i - MANY),
    })),
  );

  const { trips } = (await call(getMyTrips, { user })).body;
  expect(trips.map(({ name }: { name: string }) => name)).toEqual(numbers(MANY - 1, 100, -1));
});

it("lists the 100 latest reservations, or the next 100", async () => {
  const [user, station] = [await makeUser(), await makeStation()];
  await Reservation.insertMany(
    Array.from({ length: MANY }, (_, i) => ({
      user: user._id,
      station: station._id,
      connectorType: "CCS2",
      startTime: later(i + 1),
      endTime: later(i + 2),
      notes: `${i}`,
    })),
  );
  const listed = async (query: Record<string, string>) =>
    (await call(getMyReservations, { user, query })).body.reservations.map(
      ({ notes }: { notes: string }) => notes,
    );

  expect(await listed({})).toEqual(numbers(MANY - 1, 100, -1));
  expect(await listed({ upcoming: "true" })).toEqual(numbers(0, 100, 1));
});
