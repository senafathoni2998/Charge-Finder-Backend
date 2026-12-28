import { languageOf } from "../language";

describe("languageOf", () => {
  it.each([
    ["en", "en"],
    ["en-US", "en"],
    ["id", "id"],
    [undefined, "id"],
    [null, "id"],
    // String() throws on this one.
    [{ toString: 1 }, "id"],
  ])("reads %j as %s", (language, expected) => {
    expect(languageOf({ body: { language } })).toBe(expected);
  });
});
