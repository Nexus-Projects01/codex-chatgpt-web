import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResponseStateStore, type ResponseRetention } from "../src/responses/state-store";
import { expandPreviousResponseInput, flushResponseState, previousResponseReplayPrefixLength, rememberResponseState } from "../src/responses/state";

const defaults: ResponseRetention = { ttlMs: 60_000, maxResponses: 100, maxBytes: 64 * 1024 * 1024 };
let home: string;
let path: string;
let originalHome: string | undefined;
let instances: ResponseStateStore[];

function open(overrides: Partial<ResponseRetention> = {}, legacy?: string): ResponseStateStore {
  const instance = new ResponseStateStore(path, { ...defaults, ...overrides }, legacy);
  instances.push(instance);
  return instance;
}

function close(instance: ResponseStateStore): void {
  instance.close();
  instances = instances.filter(value => value !== instance);
}

function inspect(): { nodes: number; payloads: number; invalidNodes: number; invalidPayloads: number } {
  const db = new Database(path, { readonly: true });
  try {
    return db.query<{ nodes: number; payloads: number; invalidNodes: number; invalidPayloads: number }, []>(`
      SELECT (SELECT COUNT(*) FROM nodes) nodes,
        (SELECT COUNT(*) FROM payloads) payloads,
        (SELECT COUNT(*) FROM nodes n WHERE refs = 0 OR refs !=
          (SELECT COUNT(*) FROM nodes WHERE parent = n.id) +
          (SELECT COUNT(*) FROM responses WHERE head = n.id)) invalidNodes,
        (SELECT COUNT(*) FROM payloads p WHERE refs = 0 OR refs !=
          (SELECT COUNT(*) FROM nodes WHERE digest = p.digest)) invalidPayloads
    `).get()!;
  } finally { db.close(); }
}

beforeEach(() => {
  flushResponseState();
  originalHome = process.env.CODEX_CHATGPT_WEB_HOME;
  home = mkdtempSync(join(tmpdir(), "response-state-test-"));
  path = join(home, "responses-state.sqlite");
  process.env.CODEX_CHATGPT_WEB_HOME = home;
  instances = [];
});

afterEach(() => {
  flushResponseState();
  for (const instance of instances) instance.close();
  if (originalHome === undefined) delete process.env.CODEX_CHATGPT_WEB_HOME;
  else process.env.CODEX_CHATGPT_WEB_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe("SQLite response state", () => {
  test("persists across processes without a graceful close", () => {
    const child = Bun.spawnSync([process.execPath, "-e", `
      import { rememberResponseState } from './src/responses/state';
      rememberResponseState({input: 'hello'}, {id: 'saved', output: [{role:'assistant', content:'world'}]});
      process.exit(0);
    `], { env: { ...process.env, CODEX_CHATGPT_WEB_HOME: home }, stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode).toBe(0);
    const request = expandPreviousResponseInput({ previous_response_id: "saved", input: "again" });
    expect(request).toEqual({ previous_response_id: "saved", input: [
      { role: "user", content: "hello" }, { role: "assistant", content: "world" }, { role: "user", content: "again" },
    ] });
    expect(previousResponseReplayPrefixLength(request)).toBe(2);
    expect(previousResponseReplayPrefixLength({ ...(request as object) })).toBe(0);
  });

  test("shares prefixes and content, preserves branches when a parent ID is replaced", () => {
    const db = open();
    db.write("parent", ["a", "b"]);
    const prior = db.readHistory("parent")!;
    db.write("left", ["a", "b", "c"], Date.now(), prior);
    db.write("right", ["a", "b", "a"], Date.now(), prior);
    expect(inspect()).toEqual({ nodes: 4, payloads: 3, invalidNodes: 0, invalidPayloads: 0 });
    db.write("parent", ["replacement"]);
    db.write("left", ["a", "b", "c"]);
    expect(db.read("right")).toEqual(["a", "b", "a"]);
    expect(db.read("left")).toEqual(["a", "b", "c"]);
    expect(inspect()).toEqual({ nodes: 5, payloads: 4, invalidNodes: 0, invalidPayloads: 0 });
    close(db);
    expect(open().read("right")).toEqual(["a", "b", "a"]);
  });

  test("falls back when the replayed prefix changes or its original ID disappears", () => {
    const db = open({ maxResponses: 2 });
    db.write("old", [{ value: 1 }]);
    const prior = db.readHistory("old")!;
    db.write("changed", [{ value: 2 }, "new"], Date.now(), prior);
    expect(db.read("changed")).toEqual([{ value: 2 }, "new"]);
    db.write("other", ["independent"]);
    expect(db.read("old")).toBeUndefined();
    db.write("continued", [...prior.items, "suffix"], Date.now(), prior);
    expect(db.read("continued")).toEqual([{ value: 1 }, "suffix"]);
    expect(inspect()).toEqual({ nodes: 3, payloads: 3, invalidNodes: 0, invalidPayloads: 0 });
  });

  test("evicts expired IDs while retaining live ancestors and collects abandoned content", () => {
    const db = open({ ttlMs: 100, maxResponses: 2 });
    const now = Date.now();
    db.write("old", ["a"], now - 150);
    db.write("branch", ["a", "b"], now - 90);
    db.write("unrelated", ["z"], now - 80);
    db.write("new", ["a", "b", "c"], now);
    expect(db.read("old", now)).toBeUndefined();
    expect(db.read("branch", now)).toBeUndefined();
    expect(db.read("new", now)).toEqual(["a", "b", "c"]);
    db.write("latest", ["only"], now + 101);
    expect(db.read("new", now + 101)).toBeUndefined();
    expect(inspect()).toEqual({ nodes: 1, payloads: 1, invalidNodes: 0, invalidPayloads: 0 });
  });

  test("retains a large attachment once and preserves the newest oversized history", () => {
    const db = open({ maxBytes: 1024 });
    const image = { type: "input_image", image_url: `data:image/png;base64,${"A".repeat(3 * 1024 * 1024)}` };
    db.write("first", [image]);
    db.write("last", [image, image]);
    expect(db.read("first") === undefined).toBe(true);
    expect(JSON.stringify(db.read("last")) === JSON.stringify([image, image])).toBe(true);
    expect(inspect()).toEqual({ nodes: 2, payloads: 1, invalidNodes: 0, invalidPayloads: 0 });
    close(db);
    expect(JSON.stringify(open({ maxBytes: 1024 }).read("last")) === JSON.stringify([image, image])).toBe(true);
  });

  test("imports the old snapshot once, keeps the source intact, and skips invalid entries", () => {
    const legacy = join(home, "responses-state.json");
    const now = Date.now();
    const contents = JSON.stringify({ version: 1, states: [
      ["valid", { createdAt: now, items: ["old"] }],
      ["expired", { createdAt: now - 120_000, items: ["expired"] }],
      ["malformed", null],
    ] });
    writeFileSync(legacy, contents);
    const db = open({}, legacy);
    expect(db.read("valid")).toEqual(["old"]);
    expect(db.read("expired")).toBeUndefined();
    expect(readFileSync(legacy, "utf8")).toBe(contents);
    db.write("valid", ["updated"]);
    close(db);
    writeFileSync(legacy, JSON.stringify({ version: 1, states: [["another", { createdAt: now, items: ["other"] }]] }));
    const reopened = open({}, legacy);
    expect(reopened.read("valid")).toEqual(["updated"]);
    expect(reopened.read("another")).toBeUndefined();
  });

  test("corrupt legacy JSON does not prevent new durable writes", () => {
    const legacy = join(home, "responses-state.json");
    writeFileSync(legacy, "{broken");
    const db = open({}, legacy);
    db.write("valid", ["new"]);
    close(db);
    expect(open({}, legacy).read("valid")).toEqual(["new"]);
    expect(readFileSync(legacy, "utf8")).toBe("{broken");
  });

  test("rolls back partially appended history on serialization failure", () => {
    const db = open();
    db.write("existing", ["before"]);
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(() => db.write("existing", ["uncommitted", cyclic])).toThrow();
    expect(db.read("existing")).toEqual(["before"]);
    expect(inspect()).toEqual({ nodes: 1, payloads: 1, invalidNodes: 0, invalidPayloads: 0 });
  });

  test("independent connections observe committed writes and preserve shared history", () => {
    const first = open();
    const second = open();
    first.write("root", ["shared"]);
    const parent = second.readHistory("root")!;
    second.write("branch-a", ["shared", "a"], Date.now(), parent);
    first.write("branch-b", ["shared", "b"]);
    expect(second.read("branch-b")).toEqual(["shared", "b"]);
    expect(first.read("branch-a")).toEqual(["shared", "a"]);
    expect(inspect()).toEqual({ nodes: 3, payloads: 3, invalidNodes: 0, invalidPayloads: 0 });
  });

  test("proxy honors store, force and terminal status rules and isolates homes", () => {
    const output = ["result"];
    rememberResponseState({ input: "query", store: false }, { id: "ignored", output });
    rememberResponseState({ input: "query", store: false }, { id: "forced", output }, { force: true });
    rememberResponseState({}, { id: "failed", output, status: "failed" });
    rememberResponseState({}, { id: "filtered", output, status: "incomplete", incomplete_details: { reason: "content_filter" } });
    rememberResponseState({}, { id: "partial", output, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
    for (const id of ["ignored", "failed", "filtered"]) {
      const request = { previous_response_id: id };
      expect(expandPreviousResponseInput(request)).toBe(request);
    }
    expect(expandPreviousResponseInput({ previous_response_id: "partial" })).toEqual({ previous_response_id: "partial", input: output });
    const request = { previous_response_id: "forced" };
    const expanded = expandPreviousResponseInput(request);
    expect(previousResponseReplayPrefixLength(expanded)).toBe(2);
    const otherHome = join(home, "other");
    process.env.CODEX_CHATGPT_WEB_HOME = otherHome;
    expect(expandPreviousResponseInput(request)).toBe(request);
    process.env.CODEX_CHATGPT_WEB_HOME = home;
    expect(expandPreviousResponseInput(request)).toEqual(expanded);
  });
});
