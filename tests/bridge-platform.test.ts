import { expect, test } from "bun:test";
import { bridgeToResponsesSSE } from "../src/bridge";
import type { AdapterEvent } from "../src/types";

async function* completedEvents(chunks = 1): AsyncGenerator<AdapterEvent> {
  for (let index = 0; index < chunks; index++) {
    yield { type: "text_delta", text: `chunk-${index}:` + "x".repeat(2_048) };
  }
  yield { type: "done", endTurn: true };
}

function responseStream(platform: NodeJS.Platform, chunks = 1): ReadableStream<Uint8Array> {
  return bridgeToResponsesSSE(
    completedEvents(chunks),
    "chatgpt-web/test",
    undefined,
    undefined,
    undefined,
    undefined,
    2_000,
    { streamPlatform: platform },
  );
}

test("Responses SSE completes through the Windows push stream", async () => {
  const body = await new Response(responseStream("win32")).text();

  expect(body).toContain("event: response.completed");
  expect(body).toEndWith("data: [DONE]\n\n");
});

test.each(["darwin", "win32"] as const)("%s SSE remains decodable through Bun.serve under sustained chunking", async platform => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response(responseStream(platform, 64), {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "X-Accel-Buffering": "no",
        },
      });
    },
  });

  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/responses`);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(body).toContain("chunk-63:");
    expect(body).toContain("event: response.completed");
    expect(body).toEndWith("data: [DONE]\n\n");
  } finally {
    await server.stop(true);
  }
});

test("Windows demand pauses upstream reads under backpressure and resumes without polling", async () => {
  let reads = 0;
  async function* events(): AsyncGenerator<AdapterEvent> {
    for (let index = 0; index < 32; index++) {
      reads++;
      yield { type: "text_delta", text: `part-${index} ` };
    }
    yield { type: "done", endTurn: true };
  }
  const stream = bridgeToResponsesSSE(events(), "test", undefined, undefined, undefined, undefined,
    2_000, { streamPlatform: "win32" });
  const reader = stream.getReader();
  try {
    expect((await reader.read()).done).toBeFalse();
    await Bun.sleep(20);
    const pausedReads = reads;
    expect(pausedReads).toBe(1);
    await Bun.sleep(50);
    expect(reads).toBe(pausedReads);
    const decoder = new TextDecoder();
    let body = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      body += decoder.decode(next.value);
    }
    expect(reads).toBe(32);
    expect(body).toContain("part-31");
    expect(body).toEndWith("data: [DONE]\n\n");
  } finally { await reader.cancel(); }
});

test("Windows demand cancellation stops a backpressured upstream", async () => {
  let reads = 0;
  let returned = 0;
  async function* events(): AsyncGenerator<AdapterEvent> {
    try {
      for (;;) {
        reads++;
        yield { type: "text_delta", text: "chunk" };
      }
    } finally { returned++; }
  }
  const stream = bridgeToResponsesSSE(events(), "test", undefined, undefined, undefined, undefined,
    2_000, { streamPlatform: "win32" });
  const reader = stream.getReader();
  await reader.read();
  await Bun.sleep(20);
  expect(reads).toBe(1);
  await reader.cancel();
  await Bun.sleep(20);
  expect(returned).toBe(1);
  expect(reads).toBe(1);
});

test.each(["win32", "darwin"] as const)("%s ignores terminal events and errors after cancellation", async platform => {
  for (const rejects of [false, true]) {
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    let returns = 0;
    let cancellations = 0;
    let completed = 0;
    let terminal = 0;
    async function* events(): AsyncGenerator<AdapterEvent> {
      try {
        started();
        await pending;
        if (rejects) throw new Error("late upstream error");
        yield { type: "done", endTurn: true };
      } finally { returns++; }
    }
    const stream = bridgeToResponsesSSE(events(), "test", undefined, undefined, undefined,
      () => { cancellations++; }, 2_000, { streamPlatform: platform,
        onCompletedResponse: () => { completed++; }, onTerminal: () => { terminal++; } });
    const reader = stream.getReader();
    try {
      await reader.read();
      await entered;
      await reader.cancel();
      release();
      const deadline = Date.now() + 1_000;
      while (!returns && Date.now() < deadline) await Bun.sleep(5);
      expect(returns).toBe(1);
      expect(cancellations).toBe(1);
      expect(completed).toBe(0);
      expect(terminal).toBe(0);
    } finally { release(); await reader.cancel(); }
  }
});

test("five concurrent Windows HTTP streams finish independently", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() { return new Response(responseStream("win32", 96)); },
  });
  try {
    const bodies = await Promise.all(Array.from({ length: 5 }, async () => {
      const response = await fetch(`http://127.0.0.1:${server.port}/v1/responses`);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let body = "";
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          body += decoder.decode(next.value, { stream: true });
          await Bun.sleep(2);
        }
        return body + decoder.decode();
      } finally { await reader.cancel(); }
    }));
    const ids = new Set<string>();
    for (const body of bodies) {
      expect(body).toContain("chunk-95:");
      expect(body).toEndWith("data: [DONE]\n\n");
      const id = /"id":"(resp_[^"]+)"/.exec(body)?.[1];
      expect(id).toBeDefined();
      ids.add(id!);
    }
    expect(ids.size).toBe(5);
  } finally { await server.stop(true); }
});

test("Windows HTTP disconnect retires the upstream iterator", async () => {
  let returned = 0;
  let cancelled = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  async function* events(): AsyncGenerator<AdapterEvent> {
    try {
      yield { type: "text_delta", text: "first chunk" };
      await pending;
      yield { type: "done", endTurn: true };
    } finally { returned++; }
  }
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response(bridgeToResponsesSSE(events(), "test", undefined, undefined, undefined,
        () => { cancelled++; release(); }, 100, { streamPlatform: "win32" }), {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  const abort = new AbortController();
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/responses`, { signal: abort.signal });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBeFalse();
    abort.abort();
    const deadline = Date.now() + 2_000;
    while (!returned && Date.now() < deadline) await Bun.sleep(10);
    expect(returned).toBe(1);
    expect(cancelled).toBe(1);
  } finally { abort.abort(); release(); await server.stop(true); }
});