"use strict";

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const seconds = value => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

// CPU as a percentage of one logical core; may exceed 100%. Never guess on the first sample.
function cpuPercent(previous, next) {
  if (!previous || !next || previous.identity !== next.identity
    || previous.cpuMicros === null || next.cpuMicros === null
    || previous.uptime === null || next.uptime === null) return null;
  const elapsed = next.uptime - previous.uptime;
  const consumed = next.cpuMicros - previous.cpuMicros;
  if (elapsed < 0.1 || consumed < 0) return null;
  return seconds(consumed / (elapsed * 10_000));
}

function sampleMain(proc) {
  let cpuMicros = null;
  let rssBytes = null;
  try { const cpu = proc.cpuUsage(); cpuMicros = count(cpu.user + cpu.system); } catch {}
  try { rssBytes = count(proc.memoryUsage.rss()); } catch {}
  return { identity: proc.pid, cpuMicros, rssBytes, uptime: seconds(proc.uptime()) };
}

function createMonitor({ supervisor, development = false, proc = process, now = Date.now }) {
  let lastMain = null;
  let lastDaemon = null;
  let inFlight = null;
  const read = async () => {
    const main = sampleMain(proc);
    const launcher = { cpuPercent: cpuPercent(lastMain, main), rssBytes: main.rssBytes, uptimeSeconds: main.uptime };
    lastMain = main;
    let daemon = null;
    let sample = null;
    // The DEV profile has no Responses daemon. Only probe the child owned by this supervisor.
    if (!development && supervisor?.daemon?.pid) {
      const child = supervisor.daemon;
      try {
        const config = supervisor.readConfig({ notify: false });
        const health = config && await supervisor.proxyHealthPayload(config);
        if (health?.service === "codex-chatgpt-web" && health.status === "ok"
          && health.mode === config.mode && health.version === config.releaseVersion
          && health.pid === child.pid && supervisor.daemon === child) {
          const metrics = health.monitoring;
          sample = { identity: child, cpuMicros: count(metrics?.cpu_micros), uptime: seconds(metrics?.process_uptime) };
          daemon = {
            cpuPercent: cpuPercent(lastDaemon, sample),
            rssBytes: count(metrics?.rss_bytes),
            uptimeSeconds: seconds(health.uptime),
            accepting: typeof health.accepting_turns === "boolean" ? health.accepting_turns : null,
            httpTurns: count(health.active_http_turns),
            browserTurns: count(health.active_browser_turns),
            localOccupied: count(metrics?.local_occupied),
            localCapacity: count(metrics?.local_capacity),
            queued: count(metrics?.queued),
          };
        }
      } catch { /* Unavailable, with no raw diagnostics in the snapshot. */ }
    }
    lastDaemon = sample;
    return { sampledAt: now(), launcher, daemon };
  };
  return () => {
    if (!inFlight) inFlight = read().finally(() => { inFlight = null; });
    return inFlight;
  };
}

module.exports = { createMonitor, cpuPercent };
