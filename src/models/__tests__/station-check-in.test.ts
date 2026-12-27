import StationCheckIn from "../station-check-in";

const USER = "507f1f77bcf86cd799439011";
const STATION = "507f1f77bcf86cd799439012";

describe("StationCheckIn model", () => {
  it("accepts a report", async () => {
    const report = new StationCheckIn({
      user: USER,
      station: STATION,
      day: "2026-12-26",
      outcome: "BROKEN",
    });
    await expect(report.validate()).resolves.toBeUndefined();
  });

  it("requires a person, a station, a day and what they found", async () => {
    const { errors } = await new StationCheckIn({}).validate().then(
      () => ({ errors: {} }),
      (err) => err,
    );
    expect(Object.keys(errors).sort()).toEqual([
      "day",
      "outcome",
      "station",
      "user",
    ]);
  });

  // This index is what stops simultaneous reports; the code only handles being told so.
  // It has to pass over reports from before there was a `day`: two of those from one
  // person would count as the same day, and then the index cannot be built at all.
  it("lets the database keep one report per person per day", () => {
    const index = StationCheckIn.schema
      .indexes()
      .find(([fields]) => "day" in fields);

    expect(index).toEqual([
      { station: 1, user: 1, day: 1 },
      expect.objectContaining({
        unique: true,
        partialFilterExpression: { day: { $exists: true } },
      }),
    ]);
  });
});
