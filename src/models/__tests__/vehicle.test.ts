import Vehicle from "../vehicle";

describe("Vehicle model", () => {
  // Nobody has said how full a car is when it is added. Making up 100% ended its
  // first session at once and used up the ticket.
  it("leaves the battery level of a new car unknown", () => {
    const vehicle = new Vehicle({
      name: "Ioniq 5",
      connector_type: ["CCS2"],
      min_power: 50,
      owner: "507f1f77bcf86cd799439011",
    });

    expect(vehicle.validateSync()).toBeUndefined();
    expect(vehicle.get("batteryPercent")).toBeUndefined();
    expect(vehicle.get("batteryStatus")).toBeUndefined();
  });
});
