import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatGptExecutionJournal } from "../src/adapters/chatgpt-web/execution-journal";
import type { AdapterEvent } from "../src/types";

let home: string;
let path: string;
let journals: ChatGptExecutionJournal[];
const finalEvents: AdapterEvent[] = [
  { type: "text_delta", text: "answer", phase: "final_answer" },
  { type: "done", stopReason: "stop", endTurn: true },
];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "execution-journal-test-"));
  path = join(home, "journal.sqlite");
  journals = [];
});

afterEach(() => {
  for (const journal of journals) journal.close();
  rmSync(home, { recursive: true, force: true });
});

function open(retention?: ConstructorParameters<typeof ChatGptExecutionJournal>[1], file = path) {
  const journal = new ChatGptExecutionJournal(file, retention);
  journals.push(journal);
  return journal;
}

test("replays the exact terminal round after a process exits without closing", () => {
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { ChatGptExecutionJournal } from "./src/adapters/chatgpt-web/execution-journal";
    const journal = new ChatGptExecutionJournal(process.env.JOURNAL_TEST_PATH!);
    if (!journal.claim("exec")) process.exit(2);
    journal.finish("exec", "round", ${JSON.stringify(finalEvents)});
    process.exit(0);
  `], { env: { ...process.env, JOURNAL_TEST_PATH: path }, stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode).toBe(0);
  const journal = open();
  expect(journal.recover("exec", "round")).toEqual({ kind: "replay", events: finalEvents });
  expect(journal.recover("exec", "other-round")).toEqual({ kind: "terminal_unavailable" });
  expect(journal.claim("exec")).toBe(false);
  expect(journal.recover("other-exec", "round")).toEqual({ kind: "missing" });
});

test("interrupted submissions and tool calls cannot be claimed again from another connection", () => {
  const a = open();
  const b = open();
  expect(a.claim("exec")).toBe(true);
  expect(b.claim("exec")).toBe(false);
  expect(b.recover("exec", "new-round")).toEqual({ kind: "interrupted", pendingCallIds: [] });
  a.recordToolBatch("exec", ["call-a", "call-b"]);
  expect(b.recover("exec", "new-round")).toEqual({ kind: "interrupted", pendingCallIds: ["call-a", "call-b"] });
  expect(b.recordResult("exec", "call-a")).toBe(true);
  expect(a.recordResult("exec", "call-a")).toBe(false);
  expect(a.recordResult("exec", "unknown")).toBe(false);
  expect(a.releaseUnsubmitted("exec")).toBe(false);
  expect(() => a.finish("exec", "round", finalEvents)).toThrow("unresolved tool calls");
  expect(a.recordResult("exec", "call-b")).toBe(true);
  a.finish("exec", "round", finalEvents);
  expect(b.recover("exec", "round")).toEqual({ kind: "replay", events: finalEvents });
});

test("rejects duplicate calls atomically and cannot replay a tool-use round", () => {
  const journal = open();
  journal.claim("exec");
  journal.recordToolBatch("exec", ["old"]);
  expect(() => journal.recordToolBatch("exec", ["new", "old"])).toThrow();
  expect(journal.recover("exec", "round")).toEqual({ kind: "interrupted", pendingCallIds: ["old"] });
  expect(() => journal.finish("exec", "round", [
    { type: "tool_call_start", id: "old", name: "shell" },
    { type: "done", stopReason: "tool_use", endTurn: false },
  ])).toThrow();
  const failure: AdapterEvent[] = [{ type: "error", message: "interrupted", retryable: false }];
  journal.finish("exec", "failed", failure);
  expect(journal.recover("exec", "failed")).toEqual({ kind: "replay", events: failure });
});

test("only an unsubmitted execution can be released for safe retry", () => {
  const journal = open();
  journal.claim("exec");
  expect(journal.releaseUnsubmitted("exec")).toBe(true);
  expect(journal.claim("exec")).toBe(true);
  expect(() => journal.finish("exec", "round", [
    { type: "error", message: "retry", retryable: true },
  ])).toThrow();
  expect(journal.recover("exec", "round").kind).toBe("interrupted");
});

test("isolates profiles and claims for five concurrent logical sessions", () => {
  const a = open();
  const b = open(undefined, join(home, "other-profile.sqlite"));
  for (let index = 0; index < 5; index++) {
    expect(a.claim(`exec-${index}`)).toBe(true);
    expect(b.recover(`exec-${index}`, "round")).toEqual({ kind: "missing" });
    a.recordToolBatch(`exec-${index}`, ["same-call-id"]);
  }
  expect(a.recover("exec-4", "round")).toEqual({ kind: "interrupted", pendingCallIds: ["same-call-id"] });
  expect(b.claim("exec-4")).toBe(true);
});

test("bounds retained replay bytes without evicting uncertain execution identities", () => {
  const now = Date.now();
  const bytes = Buffer.byteLength(JSON.stringify(finalEvents));
  const journal = open({ ttlMs: 1000, maxExecutions: 3, maxReplayBytes: bytes });
  journal.claim("uncertain", now);
  journal.claim("first", now);
  journal.finish("first", "round", finalEvents, now);
  journal.claim("second", now + 1);
  journal.finish("second", "round", finalEvents, now + 1);
  expect(journal.recover("first", "round", now + 1)).toEqual({ kind: "terminal_unavailable" });
  expect(journal.recover("second", "round", now + 1)).toEqual({ kind: "replay", events: finalEvents });
  expect(journal.claim("uncertain", now + 1)).toBe(false);
  expect(() => journal.claim("another", now + 1)).toThrow("journal is full");
  expect(journal.claim("another", now + 1002)).toBe(true);
  expect(journal.recover("uncertain", "round", now + 1002)).toEqual({ kind: "interrupted", pendingCallIds: [] });
});

test("retry authorization is exact and keeps earlier tool identities", () => {
  const a = open();
  const b = open();
  a.claim("exec");
  a.recordToolBatch("exec", ["call-a", "call-b"]);
  expect(a.prepareRetry("exec", "retry-round", ["call-a"])).toBe(false);
  expect(b.recover("exec", "retry-round")).toEqual({ kind: "interrupted", pendingCallIds: ["call-a", "call-b"] });
  expect(a.prepareRetry("exec", "retry-round", ["call-a", "call-b"])).toBe(true);
  expect(b.recover("exec", "retry-round")).toEqual({ kind: "retryable" });
  expect(b.claim("exec", Date.now(), "other-round")).toBe(false);
  expect(b.claim("exec", Date.now(), "retry-round")).toBe(true);
  expect(a.claim("exec", Date.now(), "retry-round")).toBe(false);
  expect(a.releaseUnsubmitted("exec")).toBe(false);
  expect(() => b.recordToolBatch("exec", ["call-a"])).toThrow();
  b.recordToolBatch("exec", ["call-c"]);
  expect(b.recordResult("exec", "call-c")).toBe(true);
  b.finish("exec", "retry-round", finalEvents);
  expect(a.recover("exec", "retry-round")).toEqual({ kind: "replay", events: finalEvents });
});

test("an interrupted process leaves its tool identity evidence without a live session", () => {
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { ChatGptExecutionJournal } from "./src/adapters/chatgpt-web/execution-journal";
    const journal = new ChatGptExecutionJournal(process.env.JOURNAL_TEST_PATH!);
    journal.claim("exec");
    journal.recordToolBatch("exec", ["unresolved"]);
    process.exit(0);
  `], { env: { ...process.env, JOURNAL_TEST_PATH: path }, stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode).toBe(0);
  const journal = open();
  expect(journal.claim("exec")).toBe(false);
  expect(journal.recover("exec", "round")).toEqual({ kind: "interrupted", pendingCallIds: ["unresolved"] });
});

test("persists the three-retry budget across connections", () => {
  const initial = open();
  expect(initial.claim("exec")).toBe(true);
  for (let retry = 0; retry < 3; retry++) {
    const writer = open();
    expect(writer.prepareRetry("exec", "round", [])).toBe(true);
    expect(open().claim("exec", Date.now(), "round")).toBe(true);
  }
  expect(open().prepareRetry("exec", "round", [])).toBe(false);
  expect(open().claim("exec", Date.now(), "round")).toBe(false);
});

test("a completed compaction authorizes only its exact continuation and preserves earlier call identities", () => {
  const writer = open();
  writer.claim("original");
  writer.recordToolBatch("original", ["call-a"]);
  expect(writer.authorizeCompaction("original", "alias", "summary", false, [])).toBe(false);
  expect(writer.authorizeCompaction("original", "alias", "summary", false, ["call-a"])).toBe(true);
  const reader = open();
  expect(reader.recover("alias", "new-round", Date.now(), "wrong-summary").kind).toBe("interrupted");
  expect(reader.claim("alias", Date.now(), "new-round", "wrong-summary")).toBe(false);
  expect(reader.recover("alias", "new-round", Date.now(), "summary").kind).toBe("retryable");
  expect(reader.claim("alias", Date.now(), "new-round", "summary")).toBe(true);
  expect(writer.claim("original", Date.now(), "new-round", "summary")).toBe(false);
  expect(() => reader.recordToolBatch("alias", ["call-a"])).toThrow();
  reader.recordToolBatch("alias", ["call-b"]);
  reader.recordResult("alias", "call-b");
  reader.finish("alias", "new-round", finalEvents);
  expect(writer.recover("original", "new-round")).toEqual({ kind: "replay", events: finalEvents });
});

test("preserves a terminal response for one exact compacted round without repeating submission", () => {
  const writer = open();
  writer.claim("original");
  writer.finish("original", "old-round", finalEvents);
  expect(writer.authorizeCompaction("original", "alias", "summary", true, [])).toBe(true);
  const reader = open();
  expect(reader.claim("alias", Date.now(), "new-round", "summary")).toBe(false);
  expect(reader.canPublishPreservedFinal("alias", "wrong-summary")).toBe(false);
  expect(() => reader.finish("alias", "new-round", finalEvents, Date.now(), "wrong-summary")).toThrow();
  expect(reader.canPublishPreservedFinal("alias", "summary")).toBe(true);
  reader.finish("alias", "new-round", finalEvents, Date.now(), "summary");
  expect(reader.canPublishPreservedFinal("alias", "summary")).toBe(false);
  expect(reader.recover("alias", "new-round")).toEqual({ kind: "replay", events: finalEvents });
  expect(reader.recover("original", "old-round")).toEqual({ kind: "replay", events: finalEvents });
});

test("terminal failures with unresolved calls retain their tombstone after replay expiration", () => {
  const now = Date.now();
  const writer = open({ ttlMs: 1000, maxExecutions: 3, maxReplayBytes: 4096 });
  writer.claim("exec", now);
  writer.recordToolBatch("exec", ["unresolved"], now);
  writer.finish("exec", "round", [{ type: "error", message: "failed", retryable: false }], now);
  expect(writer.recover("exec", "round", now + 1001)).toEqual({ kind: "terminal_unavailable" });
  expect(writer.claim("exec", now + 1001)).toBe(false);
});
