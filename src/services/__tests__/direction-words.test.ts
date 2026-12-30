import { sayRoads } from "../direction-words";

// Sentences of Valhalla from 29 December 2026. A road that only has a number reads as if
// the number counts exits, and it is the driver who then takes the wrong one.
describe("in Indonesian", () => {
  it.each([
    [
      "Ambil jalur keluar ke 2 ke arah Palmerah/Slipi/Tomang.",
      "Ambil jalur keluar ke arah Palmerah/Slipi/Tomang.",
    ],
    [
      "Belok kanan untuk masuk ke jalan akses ke 7 ke arah Slipi, Tomang.",
      "Belok kanan untuk masuk ke jalan akses ke arah Slipi, Tomang.",
    ],
    ["Ambil jalur keluar ke 2.", "Ambil jalur keluar."],
    ["Belok kiri ke arah 2.", "Belok kiri."],
    ["Belok kiri ke 12A.", "Belok kiri."],
    ["Belok kiri untuk masuk ke jalan akses ke 12.", "Belok kiri untuk masuk ke jalan akses."],
    ["Tetap di jalur kanan untuk melanjutkan perjalanan di 12.", "Tetap di jalur kanan."],
    ["Tetap di jalur kiri untuk masuk ke 12.", "Tetap di jalur kiri."],
    ["Lanjutkan di 2 sejauh 3 kilometer.", "Lanjutkan sejauh 3 kilometer."],
    ["Belok kiri ke arah 2/Terminal 3.", "Belok kiri ke arah Terminal 3."],
    [
      "Tetap di jalur kiri untuk melanjutkan perjalanan di 3/Jalan Tol Profesor Doktor Sedyatmo.",
      "Tetap di jalur kiri untuk melanjutkan perjalanan di Jalan Tol Profesor Doktor Sedyatmo.",
    ],
    [
      "Tetap di jalur kanan untuk masuk ke 3, Jalan Tol Profesor Doktor Sedyatmo ke arah Benda, Soekarno Hatta.",
      "Tetap di jalur kanan untuk masuk ke Jalan Tol Profesor Doktor Sedyatmo ke arah Benda, Soekarno Hatta.",
    ],
    [
      "Tetap di jalur kanan untuk masuk ke Jalan Sukajadi/249.",
      "Tetap di jalur kanan untuk masuk ke Jalan Sukajadi.",
    ],
    [
      "Tetap di jalur kanan untuk masuk ke Jalan Sukajadi, 249.",
      "Tetap di jalur kanan untuk masuk ke Jalan Sukajadi.",
    ],
    [
      "Belok kanan agar tetap di Jalan Raya Lembang/250/Jalan Ir. Soekarno.",
      "Belok kanan agar tetap di Jalan Raya Lembang/Jalan Ir. Soekarno.",
    ],
    ["Lanjutkan sejauh 1.5 kilometer.", "Lanjutkan sejauh 1,5 kilometer."],
  ])("%s", (said, better) => {
    expect(sayRoads(said, "id")).toBe(better);
  });

  it.each([
    "Lanjutkan sejauh 200 meter.",
    "Belok kiri ke Jalan 17 Agustus.",
    // These numbers belong to a name.
    "Tetap di jalur kiri ke arah Terminal 1/Terminal 2/Terminal 3.",
    "Tetap di jalur kiri ke arah Terminal 1, Terminal 2.",
    "Belok kiri ke Jalan Kemang Selatan 8/Jalan Benda.",
    "Belok kiri ke Jalan Kemang Selatan 8, Jalan Benda.",
    "Belok kiri ke Jalan Kemang Selatan 8.",
    "Masuk ke bundaran dan ambil jalur keluar kedua ke Jalan Mohammad Husni Thamrin.",
    "Belok kiri ke Jalan Asia Afrika. Lalu, dalam 300 meter, Belok kanan ke Jalan Gardujati.",
  ])("leaves this as it is: %s", (said) => {
    expect(sayRoads(said, "id")).toBe(said);
  });
});

describe("in English", () => {
  it.each([
    [
      "Take the 2 exit towards Palmerah/Slipi/Tomang.",
      "Take the exit towards Palmerah/Slipi/Tomang.",
    ],
    [
      "Turn right to take the 7 ramp towards Slipi, Tomang.",
      "Turn right to take the ramp towards Slipi, Tomang.",
    ],
    [
      "Keep left to take 3 towards Kapuk/Sediyatmo/Soekarno-Hatta.",
      "Keep left towards Kapuk/Sediyatmo/Soekarno-Hatta.",
    ],
    [
      "Keep left to stay on 3/Jalan Tol Profesor Doktor Sedyatmo.",
      "Keep left to stay on Jalan Tol Profesor Doktor Sedyatmo.",
    ],
    ["Turn left onto 3.", "Turn left."],
    ["Turn left towards 2.", "Turn left."],
    ["Keep right to stay on 12.", "Keep right."],
    ["Take the 2 exit.", "Take the exit."],
    ["Continue on 2 for 3 kilometres.", "Continue for 3 kilometres."],
  ])("%s", (said, better) => {
    expect(sayRoads(said, "en")).toBe(better);
  });

  it.each([
    "Continue for 1.5 kilometres.",
    "Take exit 12 towards Bogor.",
    "Keep left towards Terminal 1/Terminal 2/Terminal 3.",
    "Turn left onto Jalan Kemang Selatan 8, Jalan Benda.",
  ])(
    "leaves this as it is: %s",
    (said) => {
      expect(sayRoads(said, "en")).toBe(said);
    },
  );
});
