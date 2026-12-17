import { expect, test } from "bun:test";
import { runtimeMetrics } from "../src/runtime-metrics";

test("runtime monitoring publishes only aggregate process counters", () => {
  const first = runtimeMetrics();
  const second = runtimeMetrics();
  expect(Object.keys(first).sort()).toEqual(["cpu_micros", "process_uptime", "rss_bytes"]);
  expect(first.process_uptime).toBeGreaterThanOrEqual(0);
  expect(second.process_uptime).toBeGreaterThanOrEqual(first.process_uptime);
  if (first.cpu_micros !== null && second.cpu_micros !== null) {
    expect(first.cpu_micros).toBeGreaterThanOrEqual(0);
    expect(second.cpu_micros).toBeGreaterThanOrEqual(first.cpu_micros);
  }
  if (first.rss_bytes !== null) expect(first.rss_bytes).toBeGreaterThan(0);
});
