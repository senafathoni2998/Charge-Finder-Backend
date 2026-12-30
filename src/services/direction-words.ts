import type { Language } from "../utils/language";

/*
 * Toll roads and highways have a number, and Valhalla says it wherever it says a name:
 * "Ambil jalur keluar ke 2 ke arah Slipi". That is the exit to road 2, and it sounds like the
 * second exit. Drivers here do not know the numbers, so they are left out.
 */
type Change = [RegExp, string];

const BOTH: Change[] = [
  // "ke 3/Jalan Tol Sedyatmo", and "ke 3, Jalan Tol Sedyatmo" where it is meant to be spoken.
  // Not "ke arah Terminal 1/Terminal 2", where the number is part of a name.
  [
    /(?<=(?:\b(?:ke|di|arah|onto|on|take|towards) |\/|, ))\d+[A-Z]?(?:\/|, )(?=\p{L})/gu,
    "",
  ],
  // "Jalan Sukajadi/249", "Jalan Sukajadi, 249".
  [/(?<=[\p{L}.])(?:\/|, )\d+[A-Z]?(?=[/.,]|$| ke arah| towards)/gu, ""],
];

const CHANGES: Record<Language, Change[]> = {
  id: [
    ...BOTH,
    // Where there is nothing but the number.
    [
      /(?: untuk masuk ke| untuk melanjutkan perjalanan di| agar tetap di| ke arah| ke| di) \d+[A-Z]?(?=[.,]|$| ke arah | sejauh )/g,
      "",
    ],
    // 1.5 is one thousand five hundred to an Indonesian who sees no more of it.
    [/(\d)\.(\d)/g, "$1,$2"],
  ],
  en: [
    ...BOTH,
    [/\bthe \d+[A-Z]? (exit|ramp)\b/g, "the $1"],
    [
      /(?: to take| to stay on| onto| on| towards) \d+[A-Z]?(?=[.,]|$| towards | for )/g,
      "",
    ],
  ],
};

/** A sentence of Valhalla without the numbers of roads. */
export const sayRoads = (sentence: string, language: Language): string =>
  CHANGES[language].reduce((text, [from, to]) => text.replace(from, to), sentence);
