/** Aggregate process counters; no request, browser, or identity data. */
export function runtimeMetrics() {
  let cpuMicros: number | null = null;
  let rssBytes: number | null = null;
  try {
    const { user, system } = process.cpuUsage();
    const total = user + system;
    if (Number.isSafeInteger(total) && total >= 0) cpuMicros = total;
  } catch { /* Unsupported process counter. */ }
  try {
    const rss = process.memoryUsage.rss();
    if (Number.isSafeInteger(rss) && rss >= 0) rssBytes = rss;
  } catch { /* Unsupported process counter. */ }
  return { cpu_micros: cpuMicros, rss_bytes: rssBytes, process_uptime: process.uptime() };
}
