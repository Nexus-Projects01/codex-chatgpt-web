import { expect, test } from "bun:test";
import { ChatGptTextFeed, ChatGptTraceFeed, ChatGptTurnSessions } from "../src/adapters/chatgpt-web/turn-execution";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { callTurnBroker, TurnBroker } from "../src/adapters/chatgpt-web/turn-broker";
import { defaultBrokerEndpoint, isWindowsPipeEndpoint } from "../src/config";

test.skipIf(process.platform === "win32")("closing a rejected broker leaves the live socket reachable", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgw-owner-"));
  const endpoint = join(root, "broker.sock");
  const server = createServer(socket => {
    socket.once("data", bytes => {
      const request = JSON.parse(bytes.toString().trim());
      socket.end(JSON.stringify({ id: request.id, result: { ready: true } }) + "\n");
    });
  });
  const contender = TurnBroker.forSocket(endpoint);
  try {
    await new Promise<void>(resolve => server.listen(endpoint, resolve));
    chmodSync(endpoint, 0o600);
    await expect(contender.listen()).rejects.toThrow("already owned by another process");
    await contender.close();
    await contender.close();
    expect(existsSync(endpoint)).toBeTrue();
    expect(await callTurnBroker<{ ready: boolean }>(endpoint, { method: "owner_status" })).toEqual({ ready: true });
  } finally {
    await contender.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("a broker whose endpoint was busy at startup recovers once it is released", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgw-retry-"));
  const endpoint = join(root, "broker.sock");
  const previousOwner = createServer(socket => socket.destroy());
  const broker = TurnBroker.forSocket(endpoint);
  try {
    await new Promise<void>(resolve => previousOwner.listen(endpoint, resolve));
    chmodSync(endpoint, 0o600);
    // The daemon only logs this startup failure and keeps serving; later turns must not inherit it.
    await expect(broker.listen()).rejects.toThrow("already owned by another process");
    await new Promise<void>(resolve => previousOwner.close(() => resolve()));
    const token = await broker.register({
      cwd: root,
      roots: [root],
      writableRoots: [root],
      sandboxPolicy: { type: "dangerFullAccess" },
      tools: [],
    }, 10_000);
    await expect(callTurnBroker<{ bindingId: string }>(endpoint, { method: "claim", token }))
      .resolves.toMatchObject({ bindingId: expect.any(String) });
  } finally {
    await broker.close();
    if (previousOwner.listening) await new Promise<void>(resolve => previousOwner.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("explicit browser-turn cancellation aborts and removes every registered session", async () => {
  const sessions = new ChatGptTurnSessions();
  let cancelled = 0;
  const replayable = sessions.getOrCreate("turn-a", () => ({
    mode: "read-only",
    browser: Promise.resolve("done"),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel: () => { cancelled += 1; },
  }));
  await replayable.browserOutcome;
  sessions.getOrCreate("turn-b", () => ({
    mode: "read-only",
    browser: new Promise<string>(() => {}),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel: () => { cancelled += 1; },
  }));

  expect(sessions.activeCount()).toBe(1);
  expect(sessions.clear()).toBe(2);
  expect(cancelled).toBe(2);
  expect(sessions.activeCount()).toBe(0);
});

test("targeted tab cancellation settles one trace and keeps a terminal replay tombstone", async () => {
  const sessions = new ChatGptTurnSessions();
  let rejectTarget!: (error: Error) => void;
  let targetCancelled = 0;
  let otherCancelled = 0;
  const target = sessions.getOrCreate("target", () => ({
    mode: "read-only",
    browser: new Promise<string>((_resolve, reject) => { rejectTarget = reject; }),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel: () => {
      targetCancelled += 1;
      rejectTarget(new Error("browser tab closed by user"));
    },
  }), "trace_target");
  sessions.getOrCreate("other", () => ({
    mode: "read-only",
    browser: new Promise<string>(() => {}),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel: () => { otherCancelled += 1; },
  }), "trace_other");

  expect(await sessions.cancelTrace("trace_target")).toBe(1);
  expect(targetCancelled).toBe(1);
  expect(otherCancelled).toBe(0);
  expect(target.settledOutcome()).toMatchObject({ type: "error" });
  expect(sessions.activeCount()).toBe(1);
  expect(sessions.getOrCreate("target", () => {
    throw new Error("a cancelled continuation must not open a new browser tab");
  }, "trace_target")).toBe(target);
  expect(await sessions.cancelTrace("trace_target")).toBe(0);
  sessions.clear();
});

test("native interruption retires only the exact browser turn identity", async () => {
  const sessions = new ChatGptTurnSessions();
  const cancelled: string[] = [];
  const runtime = (name: string) => {
    let rejectBrowser!: (error: Error) => void;
    const browser = new Promise<string>((_resolve, reject) => { rejectBrowser = reject; });
    return {
      mode: "read-only" as const,
      browser,
      physicalSettlement: browser.then(() => undefined, () => undefined),
      trace: new ChatGptTraceFeed(),
      text: new ChatGptTextFeed(),
      cancel: (reason?: Error) => {
        cancelled.push(name);
        rejectBrowser(reason ?? new Error("cancelled"));
      },
    };
  };
  sessions.getOrCreate(
    "target",
    () => runtime("target"),
    "trace_target",
    "owner_target",
    "turn_shared",
    "thread_target",
  );
  sessions.getOrCreate(
    "other-thread",
    () => runtime("other-thread"),
    "trace_other",
    "owner_other",
    "turn_shared",
    "thread_other",
  );

  const cancellation = sessions.cancelNativeTurn(
    "thread_target",
    "turn_shared",
    new DOMException("Codex turn interrupted", "AbortError"),
  );
  expect(cancellation.cancelled).toBe(1);
  await cancellation.settlement;
  expect(cancelled).toEqual(["target"]);
  expect(sessions.find("target")).toBeUndefined();
  expect(sessions.find("other-thread")?.nativeThreadId).toBe("thread_other");
  expect(sessions.activeCount()).toBe(1);
  sessions.clear();
});

test("session cache expiry never cancels a still-active long browser turn", async () => {
  const sessions = new ChatGptTurnSessions(1);
  let cancelled = 0;
  const active = sessions.getOrCreate("long-turn", () => ({
    mode: "read-only",
    browser: new Promise<string>(() => {}),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel: () => { cancelled += 1; },
  }));

  await Bun.sleep(5);
  expect(sessions.activeCount()).toBe(1);
  expect(sessions.getOrCreate("long-turn", () => {
    throw new Error("active session must be reused");
  })).toBe(active);
  expect(cancelled).toBe(0);
  sessions.clear();
});

test("five active turns coexist and a sixth fails closed", () => {
  const sessions = new ChatGptTurnSessions();
  let cancelled = 0;
  const runtime = () => ({
    mode: "read-only" as const,
    browser: new Promise<string>(() => {}),
    physicalSettlement: Promise.resolve(),
    trace: new ChatGptTraceFeed(),
    text: new ChatGptTextFeed(),
    cancel: () => { cancelled += 1; },
  });

  const active = Array.from({ length: 5 }, (_unused, index) => (
    sessions.getOrCreate(`turn-${index + 1}`, runtime)
  ));
  expect(sessions.activeCount()).toBe(5);
  expect(cancelled).toBe(0);
  expect(() => sessions.getOrCreate("turn-6", runtime)).toThrow("at most 5 simultaneous browser turns");

  expect(sessions.getOrCreate("turn-3", () => {
    throw new Error("an in-flight turn must be reused");
  })).toBe(active[2]);
  expect(cancelled).toBe(0);
  sessions.clear();
  expect(cancelled).toBe(5);
});

test("physical browser ownership survives logical completion and detached cancellation", async () => {
  const sessions = new ChatGptTurnSessions(0);
  const release: (() => void)[] = [];
  let starts = 0;
  const runtime = () => {
    starts++;
    return {
      mode: "read-only" as const,
      browser: Promise.resolve("completed"),
      physicalSettlement: new Promise<void>(resolve => release.push(resolve)),
      trace: new ChatGptTraceFeed(),
      text: new ChatGptTextFeed(),
      cancel: () => {},
    };
  };
  const first = Array.from({ length: 5 }, (_, index) =>
    sessions.getOrCreate(`physical-${index}`, runtime, `trace-${index}`, `owner-${index}`, `turn-${index}`, `thread-${index}`));
  try {
    await Promise.all(first.map(session => session.browserOutcome));
    expect(sessions.activeCount()).toBe(0);
    expect(sessions.occupiedCount()).toBe(5);
    expect(() => sessions.getOrCreate("sixth", runtime)).toThrow("at most 5 simultaneous browser turns");
    const cancelled = sessions.cancelNativeTurn("thread-0", "turn-0", new Error("cancelled"));
    expect(cancelled.cancelled).toBe(1);
    expect(sessions.find("physical-0")).toBeUndefined();
    expect(sessions.occupiedCount()).toBe(5);
    expect(() => sessions.getOrCreate("sixth", runtime)).toThrow("at most 5 simultaneous browser turns");
    expect(starts).toBe(5);
    release[0]();
    await cancelled.settlement;
    expect(sessions.occupiedCount()).toBe(4);
    sessions.getOrCreate("sixth", runtime);
    expect(starts).toBe(6);
    expect(sessions.occupiedCount()).toBe(5);
  } finally {
    sessions.clear();
    for (const settle of release) settle();
    await Promise.all(first.map(session => session.physicalSettlement));
  }
});

function admissionFixture(options: { maxPending?: number; timeoutMs?: number } = {}) {
  const sessions = new ChatGptTurnSessions(undefined, undefined, options);
  const starts: string[] = [];
  const finishers = new Map<string, () => void>();
  const releases = new Map<string, () => void>();
  const runtime = (key: string) => () => {
    starts.push(key);
    return {
      mode: "read-only" as const,
      browser: new Promise<string>(resolve => finishers.set(key, () => resolve(key))),
      physicalSettlement: new Promise<void>(resolve => releases.set(key, resolve)),
      trace: new ChatGptTraceFeed(),
      text: new ChatGptTextFeed(),
      cancel: () => finishers.get(key)?.(),
    };
  };
  const initial = Array.from({ length: 5 }, (_, i) => sessions.getOrCreate(
    "initial-" + i, runtime("initial-" + i), undefined, "initial-owner-" + i,
  ));
  const enqueue = (key: string, owner = key, signal?: AbortSignal, trace = key) =>
    sessions.getOrCreateAfterOwnerRetirement(key, owner, runtime(key), trace, signal, key, "thread", undefined, true);
  const release = async (index: number) => {
    finishers.get("initial-" + index)!();
    await initial[index].browserOutcome;
    releases.get("initial-" + index)!();
    await initial[index].physicalSettlement;
  };
  const cleanup = async () => {
    sessions.clear();
    for (const finish of finishers.values()) finish();
    for (const settle of releases.values()) settle();
    await Promise.all(initial.map(session => session.physicalSettlement));
  };
  return { sessions, initial, starts, runtime, enqueue, release, finishers, releases, cleanup };
}

test("automatic admission queues new turns FIFO and coalesces exact replay under saturation", async () => {
  const f = admissionFixture();
  try {
    const sixth = f.enqueue("sixth");
    const seventh = f.enqueue("seventh");
    const duplicate = f.enqueue("sixth");
    expect(f.sessions.pendingCount()).toBe(3);
    expect(f.starts).toHaveLength(5);
    expect(await f.enqueue("initial-2")).toBe(f.initial[2]);
    f.finishers.get("initial-0")!();
    await f.initial[0].browserOutcome;
    expect(f.sessions.occupiedCount()).toBe(5);
    expect(f.starts).toHaveLength(5);
    await f.release(0);
    const admitted = await sixth;
    expect(await duplicate).toBe(admitted);
    expect(f.starts.slice(5)).toEqual(["sixth"]);
    expect(f.sessions.pendingCount()).toBe(1);
    expect(f.sessions.occupiedCount()).toBe(5);
    await f.release(1);
    await seventh;
    expect(f.starts.slice(5)).toEqual(["sixth", "seventh"]);
    expect(f.sessions.occupiedCount()).toBe(5);
    expect(f.sessions.pendingCount()).toBe(0);
  } finally {
    await f.cleanup();
  }
});

test("automatic admission abort, explicit native and trace cancellation and clear never start queued turns", async () => {
  const f = admissionFixture();
  try {
    const controller = new AbortController();
    const aborted = f.enqueue("abort", "owner-abort", controller.signal).catch(error => error);
    const native = f.enqueue("native").catch(error => error);
    const trace = f.enqueue("trace", "owner-trace", undefined, "trace-target").catch(error => error);
    const clear = f.enqueue("clear").catch(error => error);
    expect(f.sessions.pendingCount()).toBe(4);
    controller.abort();
    expect(f.sessions.cancelNativeTurn("thread", "native", new Error("native cancelled")).cancelled).toBe(1);
    expect(f.sessions.beginCancelTrace("trace-target", new Error("trace cancelled")).cancelled).toBe(1);
    expect(f.sessions.pendingCount()).toBe(1);
    f.sessions.clear();
    expect((await aborted).name).toBe("AbortError");
    expect((await native).message).toBe("native cancelled");
    expect((await trace).message).toBe("trace cancelled");
    expect((await clear).code).toBe("client_cancelled");
    expect(f.sessions.pendingCount()).toBe(0);
    await f.release(0);
    expect(f.starts).toHaveLength(5);
  } finally {
    await f.cleanup();
  }
});

test("automatic admission bounds pending requests and returns a typed capacity error on timeout", async () => {
  const f = admissionFixture({ maxPending: 2, timeoutMs: 40 });
  try {
    const first = f.enqueue("first").catch(error => error);
    const second = f.enqueue("second").catch(error => error);
    const third = await f.enqueue("overflow").catch(error => error);
    expect(third).toMatchObject({ status: 503, code: "chatgpt_browser_capacity", retryable: false });
    expect(f.sessions.pendingCount()).toBe(2);
    for (const error of await Promise.all([first, second])) {
      expect(error).toMatchObject({ status: 503, code: "chatgpt_browser_capacity", retryable: false });
    }
    expect(f.sessions.pendingCount()).toBe(0);
    await f.release(0);
    expect(f.starts).toHaveLength(5);
  } finally {
    await f.cleanup();
  }
});

test("automatic admission releases its queue position for same-owner retirement", async () => {
  const f = admissionFixture();
  try {
    const first = f.enqueue("first", "shared");
    const second = f.enqueue("second", "shared");
    const independent = f.enqueue("independent");
    await f.release(0);
    const firstSession = await first;
    await f.release(1);
    await independent;
    expect(f.starts.slice(5)).toEqual(["first", "independent"]);
    expect(f.sessions.pendingCount()).toBe(0);
    f.finishers.get("first")!();
    await firstSession.browserOutcome;
    f.releases.get("first")!();
    await firstSession.physicalSettlement;
    await second;
    expect(f.starts.slice(5)).toEqual(["first", "independent", "second"]);
  } finally {
    await f.cleanup();
  }
});

test("explicit cancellation wins even after capacity has granted a queued ticket", async () => {
  const f = admissionFixture();
  try {
    const pending = f.enqueue("pending").catch(error => error);
    // Physical settlement schedules a wakeup. A cancellation before resumption
    // must also revoke the granted ticket.
    f.finishers.get("initial-0")!();
    await f.initial[0].browserOutcome;
    f.releases.get("initial-0")!();
    await f.initial[0].physicalSettlement;
    const cancelled = f.sessions.cancelNativeTurn("thread", "pending", new Error("revoked"));
    expect(cancelled.cancelled).toBe(1);
    expect((await pending).message).toBe("revoked");
    expect(f.starts).toHaveLength(5);
    expect(f.sessions.pendingCount()).toBe(0);
  } finally {
    await f.cleanup();
  }
});

test("settled replay sessions expire from their last use instead of their creation time", async () => {
  const sessions = new ChatGptTurnSessions(50);
  let starts = 0;
  const start = () => {
    starts += 1;
    return {
      mode: "read-only" as const,
      browser: Promise.resolve("done"),
      physicalSettlement: Promise.resolve(),
      trace: new ChatGptTraceFeed(),
      text: new ChatGptTextFeed(),
      cancel: () => {},
    };
  };
  const first = sessions.getOrCreate("replay", start);
  await first.browserOutcome;
  await Bun.sleep(10);
  expect(sessions.getOrCreate("replay", start)).toBe(first);
  await Bun.sleep(70);
  expect(sessions.getOrCreate("replay", start)).not.toBe(first);
  expect(starts).toBe(2);
  sessions.clear();
});

test("turn broker creates its private runtime directory on a cold start", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgw-broker-"));
  const socketPath = defaultBrokerEndpoint(root);
  const broker = TurnBroker.forSocket(socketPath);
  try {
    await broker.register({
      cwd: root,
      roots: [root],
      writableRoots: [root],
      sandboxPolicy: { type: "dangerFullAccess" },
      tools: [],
    }, 10_000);
    if (process.platform === "win32") {
      expect(isWindowsPipeEndpoint(socketPath)).toBe(true);
    } else {
      expect(existsSync(socketPath)).toBe(true);
      expect(statSync(dirname(socketPath)).mode & 0o777).toBe(0o700);
    }
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("turn broker rejects a Unix socket path that leaves no room for sun_path's NUL terminator", async () => {
  if (process.platform === "win32") return;
  const socketPath = `/tmp/${"x".repeat(99)}`;
  expect(Buffer.byteLength(socketPath)).toBe(104);
  const broker = TurnBroker.forSocket(socketPath);
  try {
    await expect(broker.listen()).rejects.toThrow("103-byte limit");
  } finally {
    await broker.close();
  }
});

test("turn broker tokens do not expire while their browser turn is still alive", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgw-broker-unbounded-"));
  const socketPath = defaultBrokerEndpoint(root);
  const broker = TurnBroker.forSocket(socketPath);
  try {
    const token = await broker.register({
      cwd: root,
      roots: [root],
      writableRoots: [root],
      sandboxPolicy: { type: "dangerFullAccess" },
      tools: [],
    });
    await Bun.sleep(5);
    await expect(callTurnBroker<{ bindingId: string }>(socketPath, { method: "claim", token }))
      .resolves.toMatchObject({ bindingId: expect.any(String) });
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("turn broker revokes only channels owned by the closed browser trace", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgw-broker-targeted-"));
  const socketPath = defaultBrokerEndpoint(root);
  const broker = TurnBroker.forSocket(socketPath);
  try {
    const environment = {
      cwd: root,
      roots: [root],
      writableRoots: [root],
      sandboxPolicy: { type: "dangerFullAccess" as const },
      tools: [],
    };
    const target = await broker.register(environment, 60_000, "trace_target");
    const other = await broker.register(environment, 60_000, "trace_other");
    expect(broker.revokeTrace("trace_target")).toBe(1);
    await expect(callTurnBroker(socketPath, { method: "claim", token: target }))
      .rejects.toThrow("already finished");
    await expect(callTurnBroker<{ bindingId: string }>(socketPath, { method: "claim", token: other }))
      .resolves.toMatchObject({ bindingId: expect.any(String) });
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function unansweredBrokerEndpoint(name: string, onConnection: (socket: Socket) => void) {
  const root = mkdtempSync(join(tmpdir(), name));
  const socketPath = defaultBrokerEndpoint(root);
  if (!isWindowsPipeEndpoint(socketPath)) mkdirSync(dirname(socketPath), { recursive: true });
  const server = createServer(onConnection);
  return {
    socketPath,
    listen: () => new Promise<void>(ready => server.listen(socketPath, ready)),
    close: async () => {
      await new Promise<void>(done => server.close(() => done()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("an unbounded broker call fails when the broker closes without answering", async () => {
  const broker = unansweredBrokerEndpoint("cgw-broker-closed-", socket => socket.on("data", () => socket.end()));
  await broker.listen();
  try {
    await expect(callTurnBroker(broker.socketPath, { method: "claim", token: "turn_closed" }, null))
      .rejects.toThrow("closed the connection");
  } finally {
    await broker.close();
  }
}, 10_000);

test("bounded broker calls preserve server-owned closure before advancing the lifecycle", async () => {
  let peer!: Socket;
  let finishFrame!: () => void;
  const frameWritten = new Promise<void>(resolve => { finishFrame = resolve; });
  const broker = unansweredBrokerEndpoint("cgw-broker-frame-", socket => {
    peer = socket;
    socket.once("data", chunk => {
      const request = JSON.parse(chunk.toString().trim());
      const frame = JSON.stringify({ id: request.id, result: { ready: true } }) + "\n";
      socket.write(frame.slice(0, -1));
      setImmediate(() => { socket.write(frame.slice(-1)); finishFrame(); });
    });
  });
  await broker.listen();
  try {
    let settled = false;
    const call = callTurnBroker(broker.socketPath, { method: "owner_status" }).then(result => {
      settled = true;
      return result;
    });
    await frameWritten;
    await Bun.sleep(25);
    expect(settled).toBeFalse();
    peer.end();
    await expect(call).resolves.toEqual({ ready: true });
  } finally {
    peer?.destroy();
    await broker.close();
  }
});

test("broker frame settlement still rejects errors, wrong identities and incomplete replies", async () => {
  for (const [reply, expected] of [
    [(id: string) => JSON.stringify({ id, error: "claim rejected" }) + "\n", "claim rejected"],
    [() => '{"id":"another","result":true}\n', "response id mismatch"],
    [() => 'null\n', "invalid response frame"],
    [(id: string) => JSON.stringify({ id, result: true, error: "contradiction" }) + "\n", "invalid response frame"],
    [(id: string) => JSON.stringify({ id }), "closed the connection"],
    [() => '{broken}\n', "invalid JSON"],
  ] as const) {
    const broker = unansweredBrokerEndpoint("cgw-broker-reject-", socket => {
      socket.once("data", chunk => socket.end(reply(JSON.parse(chunk.toString().trim()).id)));
    });
    await broker.listen();
    try {
      await expect(callTurnBroker(broker.socketPath, { method: "owner_status" })).rejects.toThrow(expected);
    } finally { await broker.close(); }
  }
});

test("an unbounded broker call outlives the bounded default timeout", async () => {
  const accepted: Socket[] = [];
  const broker = unansweredBrokerEndpoint("cgw-broker-slow-", socket => { accepted.push(socket); });
  await broker.listen();
  try {
    const call = callTurnBroker(broker.socketPath, { method: "claim", token: "turn_unbounded" }, null);
    const outcome = await Promise.race([
      call.then(() => "settled", () => "settled"),
      Bun.sleep(5_300).then(() => "pending"),
    ]);
    expect(outcome).toBe("pending");
  } finally {
    for (const socket of accepted) socket.destroy();
    await broker.close();
  }
}, 15_000);

test("turn broker names the finished turn that owns a replayed handle", async () => {
  const root = mkdtempSync(join(tmpdir(), "cgw-broker-"));
  const socketPath = defaultBrokerEndpoint(root);
  const broker = TurnBroker.forSocket(socketPath);
  try {
    const token = await broker.register({
      cwd: root,
      roots: [root],
      writableRoots: [root],
      sandboxPolicy: { type: "dangerFullAccess" },
      tools: [],
    }, 60_000, "turn-alpha");
    await expect(callTurnBroker(socketPath, { method: "claim", token: ` ${token}` }))
      .rejects.toThrow("turn token is invalid, expired, or revoked");
    const claimed = await callTurnBroker<{ bindingId: string }>(socketPath, { method: "claim", token });
    broker.revoke(token);

    const rejection = async (request: Parameters<typeof callTurnBroker>[1]): Promise<string> => {
      try {
        await callTurnBroker(socketPath, request);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      throw new Error("turn broker accepted a handle it should have rejected");
    };

    const replayedBinding = await rejection({
      method: "invoke",
      bindingId: claimed.bindingId,
      wireName: "exec_command",
    });
    expect(replayedBinding).toContain("turn-alpha");
    expect(replayedBinding).toContain("has already finished");
    expect(replayedBinding).not.toContain("codex_bind_turn");

    const replayedToken = await rejection({ method: "claim", token });
    expect(replayedToken).toContain("turn-alpha");
    expect(replayedToken).toContain("can no longer run");
    expect(replayedToken).not.toContain("current task context");

    const unknownBinding = await rejection({
      method: "invoke",
      bindingId: "binding_never-issued",
      wireName: "exec_command",
    });
    expect(unknownBinding).toBe("internal Codex turn binding is invalid or expired");
  } finally {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});
