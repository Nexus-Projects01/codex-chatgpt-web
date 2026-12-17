import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { CompactionCheckpointStore } from "./compaction-checkpoint-store";
import { decodeCompactionSummary, isReadableCompactionSummaryText, SUMMARY_PREFIX } from "../../responses/compaction";
import type { CodexMessage, CodexParsedRequest } from "../../types";
import { parseRequest } from "../../responses/parser";
import { isNativeUserGoalUpdate, readNativeThreadDelegation } from "../../responses/native-context";
import type { ChatGptTurnIdentity, ChatGptTurnUserRevision } from "./environment";

interface CompletedCheckpoint {
  summaryHash: string;
  sourceHashes: ReadonlySet<string>;
  source: ChatGptTurnUserRevision;
  sourceWasSyntheticInstruction: boolean;
  taskMessage?: CodexMessage;
  taskItemId?: string;
}

// Evidence of a checkpoint actually returned by this daemon, not authority inferred from text
// that happens to look like a summary. A new process must not invent a missing handoff.
const checkpoints = new Map<string, CompletedCheckpoint>();
const MAX_CHECKPOINTS = 256;
// Once a write fails, older rows may be stale. Do not read that file again in this process.
const unavailableStores = new Set<string>();

function memoryKey(parsed: CodexParsedRequest, key: string): string {
  return JSON.stringify([parsed._compactionCheckpointStatePath ?? null, key]);
}

function withStore<T>(parsed: CodexParsedRequest, create: boolean, action: (store: CompactionCheckpointStore) => T): T | undefined {
  const path = parsed._compactionCheckpointStatePath;
  if (!path || unavailableStores.has(path) || (!create && !existsSync(path))) return undefined;
  try {
    const store = new CompactionCheckpointStore(path);
    try { return action(store); } finally { store.close(); }
  } catch (error) {
    if (create) unavailableStores.add(path);
    // Existing in-process provenance remains usable; a failed disk operation must not
    // manufacture evidence or change the already completed Responses output.
    console.warn(`[chatgpt-web] compaction checkpoint storage failed: ${error instanceof Error ? error.name : "unknown error"}`);
    return undefined;
  }
}

function serializeCheckpoint(checkpoint: CompletedCheckpoint) {
  return { version: 1, ...checkpoint, sourceHashes: [...checkpoint.sourceHashes] };
}

function deserializeCheckpoint(value: unknown): CompletedCheckpoint | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const stored = value as Record<string, unknown>;
  const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  const source = stored.source as ChatGptTurnUserRevision | undefined;
  if (stored.version !== 1 || !hash(stored.summaryHash) || !Array.isArray(stored.sourceHashes)
    || !stored.sourceHashes.length || !stored.sourceHashes.every(hash)
    || !source || typeof source !== "object" || Array.isArray(source) || !("content" in source)
    || [source.turnId, source.itemId, source.nativeTurnId].some(v => v !== undefined && typeof v !== "string")
    || !stored.sourceHashes.includes(sourceDigest(source)) || typeof stored.sourceWasSyntheticInstruction !== "boolean") return undefined;
  const task = stored.taskMessage as CodexMessage | undefined;
  if (task !== undefined) {
    if (!task || (task.role !== "user" && task.role !== "agentMessage") || !Number.isFinite(task.timestamp)
      || (typeof task.content !== "string" && (!Array.isArray(task.content) || !task.content.every(part =>
        part && ((part.type === "text" && typeof part.text === "string") || (part.type === "image" && typeof part.imageUrl === "string")))))
      || typeof stored.taskItemId !== "string" || !stored.taskItemId
      || (task.role === "user" && task.origin !== undefined && task.origin !== "codex_skill")
      || (task.role === "agentMessage" && [task.author, task.recipient].some(v => v !== undefined && typeof v !== "string"))) return undefined;
  } else if (stored.taskItemId !== undefined) return undefined;
  return { summaryHash: stored.summaryHash, sourceHashes: new Set(stored.sourceHashes), source,
    sourceWasSyntheticInstruction: stored.sourceWasSyntheticInstruction,
    ...(task ? { taskMessage: task, taskItemId: stored.taskItemId as string } : {}) };
}

function readCheckpoint(parsed: CodexParsedRequest, key: string): CompletedCheckpoint | undefined {
  return checkpoints.get(memoryKey(parsed, key)) ?? deserializeCheckpoint(withStore(parsed, false, store => store.read(key)));
}

function rememberCheckpoint(parsed: CodexParsedRequest, key: string, checkpoint: CompletedCheckpoint): void {
  const localKey = memoryKey(parsed, key);
  checkpoints.delete(localKey);
  if (withStore(parsed, true, store => store.write(key, serializeCheckpoint(checkpoint))) === true) return;
  checkpoints.set(localKey, checkpoint);
  while (checkpoints.size > MAX_CHECKPOINTS) checkpoints.delete(checkpoints.keys().next().value!);
}

function checkpointScopes(parsed: CodexParsedRequest): string[] {
  const path = parsed._compactionCheckpointStatePath ?? null;
  const local = [...checkpoints.keys()].flatMap(key => {
    const [namespace, scope] = JSON.parse(key) as [string | null, string];
    return namespace === path ? [scope] : [];
  });
  return [...new Set([...local, ...(withStore(parsed, false, store => store.scopes()) ?? [])])];
}

function scope(parsed: CodexParsedRequest, identity: ChatGptTurnIdentity): string | undefined {
  if (!identity.threadId || !identity.turnId) return undefined;
  return JSON.stringify([identity.threadId, identity.turnId, parsed.modelId, parsed.options.reasoning]);
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sourceDigest(source: ChatGptTurnUserRevision): string {
  return digest([source.turnId, source.content]);
}

function matchesRevision(item: Record<string, unknown>, source: ChatGptTurnUserRevision): boolean {
  return item.id === source.itemId
    && (source.nativeTurnId === undefined || isNativeUserGoalUpdate(item))
    && digest([(item.internal_chat_message_metadata_passthrough as { turn_id?: unknown } | undefined)?.turn_id,
      item.type === "function_call_output" ? item.output : item.content]) === digest([source.nativeTurnId ?? source.turnId, source.content]);
}

export function rememberCompactionContinuation(
  parsed: CodexParsedRequest,
  identity: ChatGptTurnIdentity,
  sources: readonly ChatGptTurnUserRevision[],
  summary: string,
): void {
  const key = scope(parsed, identity);
  if (!key || !parsed._compactionRequest || !summary || !sources[0]) return;
  const input = (parsed._rawBody as { input?: Array<Record<string, unknown>> } | undefined)?.input;
  const previous = recoverCompactionInstruction(parsed, identity);
  const prior = acceptedCheckpoint(parsed, identity);
  const priorCheckpoint = prior?.checkpoint;
  const sourceItem = Array.isArray(input) ? input.find(item => item && matchesRevision(item, sources[0]!)) : undefined;
  const metadata = sourceItem?.internal_chat_message_metadata_passthrough as {
    turn_id?: unknown; content_item_kinds?: unknown;
  } | undefined;
  const nativeGoal = sourceItem?.type === "message" && sourceItem.role === "user"
    && typeof sourceItem.id === "string" && !!sourceItem.id
    && typeof metadata?.turn_id === "string" && !!metadata.turn_id.trim()
    && Array.isArray(metadata.content_item_kinds) && metadata.content_item_kinds.length === 1
    && (metadata.content_item_kinds[0] === "goal.internal_context" || isNativeUserGoalUpdate(sourceItem));
  // Preserve only a producer-identified task already accepted as this checkpoint's source.
  // Quoted goal/delegation text and ordinary tool outputs do not qualify.
  const taskMessage = sourceItem && (nativeGoal || readNativeThreadDelegation(sourceItem))
    ? parseRequest({ model: parsed.modelId, input: [sourceItem] }).context.messages[0]
    : priorCheckpoint?.taskMessage && priorCheckpoint.sourceHashes.has(sourceDigest(sources[0]))
      && !input?.slice(prior!.summaryIndex + 1).some(item => item && matchesRevision(item, sources[0]!))
      ? priorCheckpoint.taskMessage : undefined;
  const taskItemId = sourceItem && (nativeGoal || readNativeThreadDelegation(sourceItem))
    ? String(sourceItem.id) : taskMessage ? priorCheckpoint?.taskItemId : undefined;
  // Source extraction has already authenticated this synthetic native instruction. Native
  // compaction drops goal context and delegation outputs while retaining older human messages.
  const sourceWasSyntheticInstruction = nativeGoal || sources[0].itemId !== undefined && Array.isArray(input)
    && input.some(item => item?.id === sources[0]!.itemId && item.type === "function_call_output"
      && item.name === "send_message_to_thread" && item.namespace === "codex_app" && item.call_id === undefined
      && item.output === sources[0]!.content)
    // Later compactions no longer contain the synthetic item. Carry its provenance only
    // through an exact earlier completed checkpoint, never a newer steering instruction.
    || previous?.sourceWasSyntheticInstruction === true && previous.source.itemId === sources[0].itemId
      && sourceDigest(previous.source) === sourceDigest(sources[0]);
  rememberCheckpoint(parsed, key, {
    summaryHash: digest(summary), sourceHashes: new Set(sources.map(sourceDigest)),
    source: structuredClone(sources[0]),
    sourceWasSyntheticInstruction,
    ...(taskMessage ? { taskMessage: structuredClone(taskMessage), taskItemId } : {}),
  });
}

/** Restore dropped native task context without changing authorization or raw request history. */
export function restoreCompactionTaskMessages(
  parsed: CodexParsedRequest,
  identity: ChatGptTurnIdentity,
  revisions: readonly ChatGptTurnUserRevision[],
): CodexMessage[] {
  const accepted = acceptedCheckpoint(parsed, identity);
  if (!accepted?.checkpoint.taskMessage) return parsed.context.messages;
  const { checkpoint, summaryIndex } = accepted;
  const input = (parsed._rawBody as { input?: Array<Record<string, unknown>> }).input!;
  // New steering supersedes the saved task, even when its wording repeats an older request.
  const hasNewInstruction = input.slice(summaryIndex + 1).some(item => item && revisions.some(revision =>
    matchesRevision(item, revision)));
  if (hasNewInstruction || input.some(item => item?.id === checkpoint.taskItemId)) return parsed.context.messages;
  const messageIndex = parsed.context.messages.findLastIndex(message => {
    if (message.role !== "user" || typeof message.content !== "string"
      || !isReadableCompactionSummaryText(message.content)) return false;
    const text = message.content.slice(SUMMARY_PREFIX.length + 1);
    // v1 uses one newline; decoded v2 summaries use two.
    return digest(text) === checkpoint.summaryHash || text.startsWith("\n") && digest(text.slice(1)) === checkpoint.summaryHash;
  });
  if (messageIndex < 0) return parsed.context.messages;
  return [...parsed.context.messages.slice(0, messageIndex + 1), structuredClone(checkpoint.taskMessage!),
    ...parsed.context.messages.slice(messageIndex + 1)];
}

export function isAcceptedCompactionContinuation(
  parsed: CodexParsedRequest,
  identity: ChatGptTurnIdentity,
  source: ChatGptTurnUserRevision,
): boolean {
  return acceptedCheckpoint(parsed, identity)?.checkpoint.sourceHashes.has(sourceDigest(source)) === true;
}

/** Native compaction may retain only its summary; recover the task solely from our completed handoff. */
export function recoverCompactionInstruction(
  parsed: CodexParsedRequest,
  identity: ChatGptTurnIdentity,
): { source: ChatGptTurnUserRevision; summaryIndex: number; sourceWasSyntheticInstruction: boolean } | undefined {
  const accepted = acceptedCheckpoint(parsed, identity);
  return accepted ? {
    source: structuredClone(accepted.checkpoint.source), summaryIndex: accepted.summaryIndex,
    sourceWasSyntheticInstruction: accepted.checkpoint.sourceWasSyntheticInstruction,
  } : undefined;
}

/** #935: a new native step may compact before its instruction exists in history.
 * This identifies historical compaction input only; ordinary replay keeps its turn scope. */
export function previousCompletedCompactionSource(
  parsed: CodexParsedRequest,
  identity: ChatGptTurnIdentity,
): ChatGptTurnUserRevision | undefined {
  const current = scope(parsed, identity);
  if (!parsed._compactionRequest || !current || readCheckpoint(parsed, current)) return undefined;
  let source: ChatGptTurnUserRevision | undefined;
  // acceptedCheckpoint touches LRU order, so iterate a snapshot of the keys.
  for (const key of checkpointScopes(parsed)) {
    let parts: unknown;
    try { parts = JSON.parse(key); } catch { continue; }
    if (!Array.isArray(parts) || typeof parts[0] !== "string" || typeof parts[1] !== "string") continue;
    const [threadId, turnId] = parts;
    if (threadId !== identity.threadId || turnId === identity.turnId
      || key !== scope(parsed, { ...identity, turnId })) continue;
    const previous = acceptedCheckpoint(parsed, { ...identity, turnId });
    if (!previous) continue;
    if (source) return undefined;
    source = previous.checkpoint.source;
  }
  return source ? structuredClone(source) : undefined;
}

function acceptedCheckpoint(
  parsed: CodexParsedRequest,
  identity: ChatGptTurnIdentity,
): { checkpoint: CompletedCheckpoint; summaryIndex: number } | undefined {
  const key = scope(parsed, identity);
  if (!key) return undefined;
  const latest = latestCompactionSummary(parsed, identity);
  if (!latest) return undefined;
  const checkpoint = readCheckpoint(parsed, key);
  return checkpoint && acceptsSummary(parsed, key, checkpoint, latest.summary)
    ? { checkpoint, summaryIndex: latest.summaryIndex } : undefined;
}

/** Extract the latest native summary without inferring that a handoff was accepted. */
export function latestCompactionSummary(
  parsed: CodexParsedRequest,
  identity: ChatGptTurnIdentity,
): { summary: string; summaryIndex: number } | undefined {
  const input = (parsed._rawBody as { input?: unknown[] } | undefined)?.input;
  if (!Array.isArray(input)) return undefined;
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = input[index] as Record<string, unknown> | null;
    if (!item || typeof item !== "object") continue;
    let summary: string | null;
    if (["compaction", "compaction_summary", "context_compaction"].includes(String(item.type))) {
      summary = typeof item.encrypted_content === "string" ? decodeCompactionSummary(item.encrypted_content) : null;
    } else {
      if (item.type !== "message" || item.role !== "user") continue;
      const text = typeof item.content === "string" ? item.content : Array.isArray(item.content)
        ? item.content.map(part => part?.text ?? "").join("\n") : "";
      if (!isReadableCompactionSummaryText(text)) continue;
      summary = text.slice(SUMMARY_PREFIX.length + 1);
    }
    const owner = (item.internal_chat_message_metadata_passthrough as { turn_id?: unknown } | undefined)?.turn_id;
    if (owner !== undefined && owner !== identity.turnId) return undefined;
    return summary !== null ? { summary, summaryIndex: index } : undefined;
  }
  return undefined;
}

function acceptsSummary(parsed: CodexParsedRequest, key: string, checkpoint: CompletedCheckpoint, summary: string): boolean {
  if (digest(summary) !== checkpoint.summaryHash) return false;
  // Keep in-memory provenance ordered by actual use and refresh durable retention only
  // when the exact completed handoff still exists.
  const localKey = memoryKey(parsed, key);
  if (checkpoints.delete(localKey)) checkpoints.set(localKey, checkpoint);
  else return withStore(parsed, false, store => store.touch(key, serializeCheckpoint(checkpoint))) === true;
  return true;
}
