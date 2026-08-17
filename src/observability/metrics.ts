/**
 * A deliberately tiny metrics registry.
 *
 * The point is not general-purpose instrumentation — it is that the failure modes
 * this phase fixed are otherwise invisible. A stranded charging session pins a
 * physical connector port and locks out every user of that connector, and until
 * the sweeper existed nobody could tell it was happening. A counter that only
 * moves when something is wrong is worth more than a dashboard of averages.
 *
 * Prometheus text format so it can be scraped without an adapter, and no
 * dependency: prom-client would earn its place once there are histograms to keep,
 * but counting a handful of integers does not need a library.
 */

type Gauge = () => number;

const counters = new Map<string, number>();
const gauges = new Map<string, { help: string; read: Gauge }>();
const helpText = new Map<string, string>();

export const incrementCounter = (name: string, by = 1, help?: string): void => {
  counters.set(name, (counters.get(name) ?? 0) + by);
  if (help && !helpText.has(name)) helpText.set(name, help);
};

export const registerGauge = (name: string, help: string, read: Gauge): void => {
  gauges.set(name, { help, read });
};

// Exposed for tests; production never needs to reset.
export const resetMetrics = (): void => {
  counters.clear();
  gauges.clear();
  helpText.clear();
};

const line = (name: string, help: string, type: string, value: number) =>
  `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n${name} ${value}`;

export const renderMetrics = (): string => {
  const blocks: string[] = [];

  for (const [name, value] of counters) {
    blocks.push(line(name, helpText.get(name) ?? name, "counter", value));
  }

  for (const [name, { help, read }] of gauges) {
    let value: number;
    try {
      value = read();
    } catch {
      // A broken gauge must not take the whole scrape down with it.
      continue;
    }
    blocks.push(line(name, help, "gauge", value));
  }

  return `${blocks.join("\n")}\n`;
};
