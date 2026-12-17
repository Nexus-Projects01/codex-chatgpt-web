const test = require("node:test");
const assert = require("node:assert/strict");
const { createMonitor, cpuPercent } = require("../electron/monitoring.cjs");

function fixture() {
  let uptime = 1;
  let probes = 0;
  const config = { mode: "full", releaseVersion: "test" };
  const child = { pid: 42 };
  const health = {
    service: "codex-chatgpt-web", status: "ok", mode: "full", version: "test", pid: 42,
    uptime: 1, accepting_turns: true, active_http_turns: 2, active_browser_turns: 3,
    monitoring: { cpu_micros: 200_000, process_uptime: 1, rss_bytes: 123, local_occupied: 2, local_capacity: 5, queued: 1, prompt: "private" },
    token: "secret", path: "/private", logs: ["sensitive"],
  };
  const supervisor = {
    daemon: child,
    readConfig: opts => { assert.deepEqual(opts, { notify: false }); return config; },
    proxyHealthPayload: async c => { assert.equal(c, config); probes++; return health; },
  };
  const proc = { pid: 11, uptime: () => uptime, cpuUsage: () => ({ user: uptime * 100_000, system: 0 }), memoryUsage: { rss: () => 456 } };
  return { supervisor, health, proc, advance: () => { uptime++; health.uptime++; health.monitoring.process_uptime++; health.monitoring.cpu_micros += 500_000; }, probes: () => probes };
}

test("monitor samples owned daemon and launcher without leaking unrecognized health fields", async () => {
  const f = fixture();
  const monitor = createMonitor({ ...f, now: () => 7 });
  const first = await monitor();
  assert.deepEqual(first, { sampledAt: 7, launcher: { cpuPercent: null, rssBytes: 456, uptimeSeconds: 1 },
    daemon: { cpuPercent: null, rssBytes: 123, uptimeSeconds: 1, accepting: true, httpTurns: 2, browserTurns: 3, localOccupied: 2, localCapacity: 5, queued: 1 } });
  f.advance();
  const second = await monitor();
  assert.equal(second.launcher.cpuPercent, 10);
  assert.equal(second.daemon.cpuPercent, 50);
  assert.equal(f.probes(), 2);
});

test("DEV never probes the daemon; unavailable and restarted daemons reset sampling", async () => {
  const f = fixture();
  assert.equal((await createMonitor({ ...f, development: true })()).daemon, null);
  assert.equal(f.probes(), 0);
  const monitor = createMonitor(f);
  await monitor();
  f.advance();
  f.health.pid = 99;
  assert.equal((await monitor()).daemon, null);
  f.health.pid = 42;
  f.advance();
  assert.equal((await monitor()).daemon.cpuPercent, null);
  f.supervisor.daemon = { pid: 42 };
  f.advance();
  assert.equal((await monitor()).daemon.cpuPercent, null);
  f.supervisor.daemon = null;
  assert.equal((await monitor()).daemon, null);
});

test("older runtime and invalid metric values stay unavailable; concurrent requests share a sample", async () => {
  const f = fixture();
  const monitor = createMonitor(f);
  delete f.health.monitoring;
  f.health.active_http_turns = -1;
  f.health.active_browser_turns = "2";
  const first = monitor(), second = monitor();
  assert.equal(first, second);
  assert.deepEqual((await first).daemon, { cpuPercent: null, rssBytes: null, uptimeSeconds: 1, accepting: true, httpTurns: null, browserTurns: null, localOccupied: null, localCapacity: null, queued: null });
  assert.equal(f.probes(), 1);
  f.supervisor.proxyHealthPayload = async () => { throw new Error("private"); };
  assert.equal((await monitor()).daemon, null);
});

test("CPU rejects tiny intervals, counter resets and unrelated processes", () => {
  const p = { identity: 1, cpuMicros: 100, uptime: 1 };
  assert.equal(cpuPercent(null, p), null);
  assert.equal(cpuPercent(p, { ...p, uptime: 1.01, cpuMicros: 1000 }), null);
  assert.equal(cpuPercent(p, { ...p, uptime: 2, cpuMicros: 0 }), null);
  assert.equal(cpuPercent(p, { ...p, uptime: 2, identity: 2 }), null);
  assert.equal(cpuPercent(p, { ...p, uptime: 2, cpuMicros: 2_000_100 }), 200);
});
