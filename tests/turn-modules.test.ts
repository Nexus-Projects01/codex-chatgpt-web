import { expect, test } from "bun:test";
import * as legacy from "../src/adapters/chatgpt-web/turn-execution";
import { ChatGptTextFeed, ChatGptTraceFeed } from "../src/adapters/chatgpt-web/turn-feeds";
import * as identity from "../src/adapters/chatgpt-web/turn-identity";

test("the turn execution module preserves the identity and feed exports", () => {
  expect(legacy.ChatGptTextFeed).toBe(ChatGptTextFeed);
  expect(legacy.ChatGptTraceFeed).toBe(ChatGptTraceFeed);
  for (const name of [
    "chatGptTurnExecutionKey", "chatGptInstructionLineage", "chatGptTurnRoundKey",
    "chatGptTurnRetryKey", "chatGptThreadOwnershipKey", "chatGptCompactionSourceExecutionKey",
  ] as const) expect(legacy[name]).toBe(identity[name]);
});

test("the trace feed preserves normalization, continuation whitespace and progress observers", async () => {
  const feed = new ChatGptTraceFeed();
  let progress = 0;
  const unsubscribe = feed.observeProgress(() => { progress += 1; });
  const waiting = feed.wait();
  feed.push({ kind: "reasoning", text: "   " });
  expect(progress).toBe(0);
  feed.push({ kind: "reasoning", text: "  first  " });
  await waiting;
  feed.push({ kind: "commentary", text: " continued ", continuation: true });
  unsubscribe();
  feed.recordProgress();
  expect(progress).toBe(2);
  expect(feed.drain()).toEqual([
    { kind: "reasoning", text: "first" },
    { kind: "commentary", text: " continued ", continuation: true },
  ]);
  expect(feed.drain()).toEqual([]);
  const abort = new AbortController();
  const aborted = feed.wait(abort.signal);
  abort.abort();
  await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
});

test("the text feed keeps the complete text independent of drained chunks and aborted waiters", async () => {
  const feed = new ChatGptTextFeed();
  const abort = new AbortController();
  const abandoned = feed.wait(abort.signal);
  const waiting = feed.wait();
  abort.abort();
  await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
  feed.push("first ");
  await waiting;
  expect(feed.drain()).toEqual(["first "]);
  feed.push("");
  feed.push("second");
  await feed.wait();
  expect(feed.drain()).toEqual(["second"]);
  expect(feed.value()).toBe("first second");
});
