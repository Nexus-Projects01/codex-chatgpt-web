import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandPreviousResponseInput, flushResponseState, rememberResponseState } from "../src/responses/state";

const turns = 40;
const payload = "x".repeat(4_096);

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0;
}

function worker(chains: number): void {
  const home = process.env.CODEX_CHATGPT_WEB_HOME!;
  const samples: number[] = [];
  const start = performance.now();
  const cpu = process.cpuUsage();
  const rss = process.memoryUsage().rss;
  let peakRss = rss;
  for (let turn = 0; turn < turns; turn++) {
    for (let chain = 0; chain < chains; chain++) {
      const before = performance.now();
      const request = {
        input: [{ role: "user", content: `${chain}:${turn}:${payload}` }],
        ...(turn ? { previous_response_id: `response-${chain}-${turn - 1}` } : {}),
      };
      const expanded = expandPreviousResponseInput(request) as typeof request;
      if (expanded.input.length !== turn * 2 + 1) throw new Error("Continuation history was lost");
      rememberResponseState(expanded, {
        id: `response-${chain}-${turn}`,
        status: "completed",
        output: [{ role: "assistant", content: `Answer ${chain}:${turn}` }],
      });
      samples.push(performance.now() - before);
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }
  }
  const flushStart = performance.now();
  flushResponseState();
  const flushMs = performance.now() - flushStart;
  const usage = process.cpuUsage(cpu);
  const diskBytes = readdirSync(home)
    .filter(name => name.startsWith("responses-state"))
    .reduce((sum, name) => sum + statSync(join(home, name)).size, 0);
  console.log(JSON.stringify({
    chains, turns, totalResponses: samples.length,
    elapsedMs: Math.round(performance.now() - start),
    p95TurnMs: Number(p95(samples).toFixed(2)),
    flushMs: Number(flushMs.toFixed(2)),
    cpuMs: Math.round((usage.user + usage.system) / 1000),
    peakRssIncreaseBytes: peakRss - rss,
    diskBytes,
  }));
}

if (process.argv[2] === "--worker") {
  worker(Number(process.argv[3]));
} else {
  for (const chains of [1, 3, 5]) {
    const home = mkdtempSync(join(tmpdir(), "codex-response-benchmark-"));
    try {
      const result = Bun.spawnSync([process.execPath, import.meta.path, "--worker", String(chains)], {
        env: { ...process.env, CODEX_CHATGPT_WEB_HOME: home },
        stdout: "pipe", stderr: "pipe",
      });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      console.log(result.stdout.toString().trim());
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
}
