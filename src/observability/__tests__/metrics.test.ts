import {
  incrementCounter,
  registerGauge,
  renderMetrics,
  resetMetrics,
} from "../metrics";

describe("metrics", () => {
  beforeEach(() => {
    resetMetrics();
  });

  it("accumulates a counter across increments", () => {
    incrementCounter("cf_charging_tickets_reconciled_total", 2, "Reconciled");
    incrementCounter("cf_charging_tickets_reconciled_total", 3);

    expect(renderMetrics()).toContain(
      "cf_charging_tickets_reconciled_total 5"
    );
  });

  it("emits HELP and TYPE so a scrape is self-describing", () => {
    incrementCounter("cf_thing_total", 1, "A thing happened");

    const output = renderMetrics();
    expect(output).toContain("# HELP cf_thing_total A thing happened");
    expect(output).toContain("# TYPE cf_thing_total counter");
  });

  it("reads a gauge at scrape time, not registration time", () => {
    let live = 1;
    registerGauge("cf_active_timers", "Live charging timers", () => live);

    expect(renderMetrics()).toContain("cf_active_timers 1");
    live = 7;
    expect(renderMetrics()).toContain("cf_active_timers 7");
  });

  // A metrics endpoint that can 500 is worse than none: it makes the monitoring
  // system report the app as down when only the gauge is broken.
  it("skips a throwing gauge instead of failing the whole scrape", () => {
    registerGauge("cf_broken", "Broken", () => {
      throw new Error("nope");
    });
    incrementCounter("cf_fine_total", 1, "Fine");

    const output = renderMetrics();
    expect(output).toContain("cf_fine_total 1");
    expect(output).not.toContain("cf_broken ");
  });
});
