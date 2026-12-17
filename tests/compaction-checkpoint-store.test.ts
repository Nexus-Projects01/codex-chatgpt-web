import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompactionCheckpointStore } from "../src/adapters/chatgpt-web/compaction-checkpoint-store";
import { rememberCompactionContinuation, recoverCompactionInstruction, restoreCompactionTaskMessages } from "../src/adapters/chatgpt-web/compaction-continuation";
import { chatGptTurnUserRevisionHistory, extractChatGptTurnUserRevision } from "../src/adapters/chatgpt-web/environment";
import { encodeCompactionSummary, SUMMARY_PREFIX } from "../src/responses/compaction";
import { parseRequest } from "../src/responses/parser";
import { defaultConfig } from "../src/config";
import { compactRequest, responseRequest } from "../src/server";

let root: string;
let path: string;
let stores: CompactionCheckpointStore[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "compaction-checkpoint-test-"));
  path = join(root, "checkpoints.sqlite");
  stores = [];
});
afterEach(() => {
  for (const store of stores) store.close();
  rmSync(root, { recursive: true, force: true });
});
function open(retention?: ConstructorParameters<typeof CompactionCheckpointStore>[1]) {
  const store = new CompactionCheckpointStore(path, retention);
  stores.push(store);
  return store;
}
const identity = { threadId: "checkpoint-thread", turnId: "checkpoint-turn" };
const model = "chatgpt-web/high";
const task = { type: "message", role: "user", id: "native-goal",
  content: '<codex_internal_context source="goal">Continue implementation.</codex_internal_context>',
  internal_chat_message_metadata_passthrough: { turn_id: identity.turnId, content_item_kinds: ["goal.internal_context"] } };
const source = { itemId: task.id, turnId: identity.turnId, content: task.content };
const body = { model, input: [task], client_metadata: {
  "x-codex-turn-metadata": JSON.stringify({ thread_id: identity.threadId, turn_id: identity.turnId }),
} };
function resume(summary: string, file = path, modelId = model, reasoning = "high") {
  const parsed = parseRequest({ ...body, model: modelId, reasoning: { effort: reasoning },
    input: [{ type: "compaction", encrypted_content: encodeCompactionSummary(summary) }] });
  parsed._compactionCheckpointStatePath = file;
  return parsed;
}

test("durable provenance and native goal survive a separate Bun process", () => {
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { parseRequest } from "./src/responses/parser";
    import { rememberCompactionContinuation } from "./src/adapters/chatgpt-web/compaction-continuation";
    const parsed = parseRequest({ ...${JSON.stringify(body)}, reasoning: { effort: "high" } });
    parsed._compactionRequest = true;
    parsed._compactionCheckpointStatePath = process.env.CHECKPOINT_TEST_PATH;
    rememberCompactionContinuation(parsed, ${JSON.stringify(identity)}, [${JSON.stringify(source)}], "Exact summary");
  `], { env: { ...process.env, CHECKPOINT_TEST_PATH: path }, stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode).toBe(0);
  expect(existsSync(path)).toBe(true);
  const parsed = resume("Exact summary");
  expect(recoverCompactionInstruction(parsed, identity)?.source).toEqual(source);
  const restored = restoreCompactionTaskMessages(parsed, identity, chatGptTurnUserRevisionHistory(parsed));
  expect(restored.filter(message => message.content === task.content)).toHaveLength(1);
  expect(recoverCompactionInstruction(resume("Altered summary"), identity)).toBeUndefined();
  expect(recoverCompactionInstruction(resume("Exact summary", join(root, "other.sqlite")), identity)).toBeUndefined();
  expect(recoverCompactionInstruction(parsed, { ...identity, turnId: "other" })).toBeUndefined();
  expect(recoverCompactionInstruction(parsed, { ...identity, threadId: "other" })).toBeUndefined();
  expect(recoverCompactionInstruction(resume("Exact summary", path, "chatgpt-web/medium"), identity)).toBeUndefined();
  expect(recoverCompactionInstruction(resume("Exact summary", path, model, "medium"), identity)).toBeUndefined();

  parsed._compactionRequest = true;
  rememberCompactionContinuation(parsed, identity, [source], "Second exact summary");
  expect(recoverCompactionInstruction(parsed, identity)).toBeUndefined();
  const next = resume("Second exact summary");
  expect(recoverCompactionInstruction(next, identity)?.source).toEqual(source);
  expect(restoreCompactionTaskMessages(next, identity, chatGptTurnUserRevisionHistory(next))
    .filter(message => message.content === task.content)).toHaveLength(1);

  const steered = parseRequest({ ...body, reasoning: { effort: "high" }, input: [
    { type: "compaction", encrypted_content: encodeCompactionSummary("Second exact summary") },
    { ...task, id: "new-steering", content: "Stop and report.", internal_chat_message_metadata_passthrough: { turn_id: identity.turnId } },
  ] });
  steered._compactionCheckpointStatePath = path;
  expect(restoreCompactionTaskMessages(steered, identity, chatGptTurnUserRevisionHistory(steered))
    .filter(message => message.content === task.content)).toHaveLength(0);
});

test("bounds logical retention and rejects expired or oversized records", () => {
  const store = open({ ttlMs: 100, maxCount: 2, maxBytes: 20, maxRecordBytes: 12 });
  expect(store.write("a", "123456", 1)).toBe(true);
  expect(store.write("b", "123456", 2)).toBe(true);
  expect(store.write("c", "123456", 3)).toBe(true);
  expect(store.scopes(3)).toEqual(["b", "c"]);
  expect(store.read("a", 3)).toBeUndefined();
  expect(store.read("b", 103)).toBeUndefined();
  expect(store.write("c", "x".repeat(20), 4)).toBe(false);
  expect(store.read("c", 4)).toBeUndefined();
  expect(store.write("d", "1234567890", 5)).toBe(true);
  expect(store.scopes(5)).toEqual(["b", "d"]);
  expect(store.write("e", "1234567890", 6)).toBe(true);
  expect(store.scopes(6)).toEqual(["e"]);
});

test("replacement and checksum corruption cannot refresh previous evidence", () => {
  const a = open();
  const b = open();
  expect(a.write("scope", { v: 1 })).toBe(true);
  expect(b.write("scope", { v: 2 })).toBe(true);
  expect(a.touch("scope", { v: 1 })).toBe(false);
  expect(a.read("scope")).toEqual({ v: 2 });
  expect(a.touch("scope", { v: 2 })).toBe(true);
  const raw = new Database(path);
  try {
    raw.query("UPDATE compaction_checkpoints SET checksum = ? WHERE scope = ?").run("invalid", "scope");
    expect(a.read("scope")).toBeUndefined();
  } finally { raw.close(); }
});

test("rejects invalid structured checkpoint data even with a valid stored checksum", () => {
  const store = open();
  const parsed = resume("Exact summary");
  const key = JSON.stringify([identity.threadId, identity.turnId, parsed.modelId, parsed.options.reasoning]);
  expect(store.write(key, { version: 1, summaryHash: "a".repeat(64), sourceHashes: ["b".repeat(64)], source: null })).toBe(true);
  expect(recoverCompactionInstruction(parsed, identity)).toBeUndefined();
});

for (const enabled of [false, true]) {
  test(`HTTP compaction persistence opt-in=${enabled} ignores caller-provided state paths`, async () => {
    const previous = process.env.CODEX_CHATGPT_WEB_EXECUTION_JOURNAL;
    try {
      if (enabled) process.env.CODEX_CHATGPT_WEB_EXECUTION_JOURNAL = "1";
      else delete process.env.CODEX_CHATGPT_WEB_EXECUTION_JOURNAL;
      const config = defaultConfig("full");
      const untrusted = join(root, "untrusted.sqlite");
      const request = new Request("http://127.0.0.1/v1/responses/compact", {
        method: "POST", body: JSON.stringify({ ...body, _compactionCheckpointStatePath: untrusted }),
      });
      const response = await compactRequest(request, config, () => ({
        name: "checkpoint-mock",
        async runTurn(parsed, _input, emit) {
          expect(parsed._compactionCheckpointStatePath).toBe(enabled ? path : undefined);
          emit({ type: "text_delta", text: "Checkpoint complete", phase: "final_answer" });
          emit({ type: "done", stopReason: "stop", endTurn: true });
        },
      }), { rememberState: false, checkpointStatePath: path });
      expect(response.status).toBe(200);
      expect(existsSync(path)).toBe(enabled);
      expect(existsSync(untrusted)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.CODEX_CHATGPT_WEB_EXECUTION_JOURNAL;
      else process.env.CODEX_CHATGPT_WEB_EXECUTION_JOURNAL = previous;
    }
  });
}
test("failed replacement quarantines older durable evidence within the live process", () => {
  const initial = parseRequest({ ...body, reasoning: { effort: "high" } });
  initial._compactionRequest = true;
  initial._compactionCheckpointStatePath = path;
  rememberCompactionContinuation(initial, identity, [source], "Original");
  expect(recoverCompactionInstruction(resume("Original"), identity)?.source).toEqual(source);
  const db = new Database(path);
  try {
    db.exec("CREATE TRIGGER reject_replacement BEFORE INSERT ON compaction_checkpoints BEGIN SELECT RAISE(ABORT, 'test write failure'); END;");
  } finally { db.close(); }
  rememberCompactionContinuation(initial, identity, [source], "Replacement");
  expect(recoverCompactionInstruction(resume("Original"), identity)).toBeUndefined();
  expect(recoverCompactionInstruction(resume("Replacement"), identity)?.source).toEqual(source);
});

for (const format of ["v2", "memento"] as const) {
  for (const stream of [false, true]) {
    test(`durable HTTP ${format} continuation, stream=${stream}`, async () => {
      const previous = process.env.CODEX_CHATGPT_WEB_EXECUTION_JOURNAL;
      process.env.CODEX_CHATGPT_WEB_EXECUTION_JOURNAL = "1";
      try {
        const config = defaultConfig("full");
        const summary = "Resume the delegated work.";
        const delegation = { type: "function_call_output", id: "fco_delegated", name: "send_message_to_thread",
          namespace: "codex_app", output: "<codex_delegation><source_thread_id>coordinator</source_thread_id><input>Complete the next milestone.</input></codex_delegation>",
          internal_chat_message_metadata_passthrough: { turn_id: identity.turnId } };
        const metadata = { thread_id: identity.threadId, turn_id: identity.turnId, request_kind: format === "memento" ? "compaction" : "turn",
          ...(format === "memento" ? { compaction: { trigger: "auto", reason: "context_limit", implementation: "responses", phase: "pre_turn", strategy: "memento" } } : {}) };
        const req = (data: unknown) => new Request("http://127.0.0.1/v1/responses", { method: "POST", body: JSON.stringify(data) });
        const options = { rememberState: false, checkpointStatePath: path };
        const response = await responseRequest(req({ model, stream, input: [delegation, ...(format === "v2" ? [{ type: "compaction_trigger" }] : [])],
          client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) } }), config, () => ({
            name: "durable-compaction-mock", async runTurn(_parsed, _input, emit) {
              emit({ type: "text_delta", text: summary, phase: "final_answer" });
              emit({ type: "done", stopReason: "stop", endTurn: true });
            },
          }), options);
        expect(response.status).toBe(200);
        const output = await response.text();
        const envelope = stream
          ? JSON.parse(output.split("\n").find(line => line.startsWith('data: {"type":"response.completed"'))!.slice(6)).response
          : JSON.parse(output);
        expect(envelope.status).toBe("completed");
        expect(existsSync(path)).toBe(true);
        const checkpoint = format === "v2" ? envelope.output[0] : {
          type: "message", role: "user", content: [{ type: "input_text", text: `${SUMMARY_PREFIX}\n${summary}` }],
        };
        const resumed = await responseRequest(req({ model, stream: false, input: [checkpoint],
          client_metadata: { "x-codex-turn-metadata": JSON.stringify({ ...metadata, request_kind: "turn" }) } }), config, () => ({
            name: "durable-continuation-mock", async runTurn(parsed, _input, emit) {
              expect(extractChatGptTurnUserRevision(parsed)).toBe(delegation.output);
              const restored = restoreCompactionTaskMessages(parsed, identity, chatGptTurnUserRevisionHistory(parsed));
              expect(restored.filter(message => message.content === delegation.output && message.role === "agentMessage")).toHaveLength(1);
              emit({ type: "text_delta", text: "Continued", phase: "final_answer" });
              emit({ type: "done", stopReason: "stop", endTurn: true });
            },
          }), options);
        expect((await resumed.json()).status).toBe("completed");
      } finally {
        if (previous === undefined) delete process.env.CODEX_CHATGPT_WEB_EXECUTION_JOURNAL;
        else process.env.CODEX_CHATGPT_WEB_EXECUTION_JOURNAL = previous;
      }
    });
  }
}