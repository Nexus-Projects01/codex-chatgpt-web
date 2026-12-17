import { join } from "node:path";
import { getConfigDir } from "../config";
import { ResponseStateStore, type ResponseHistory, type ResponseRetention } from "./state-store";

const replayedHistory = new WeakMap<object, { store: ResponseStateStore; history: ResponseHistory }>();
let active: { home: string; store: ResponseStateStore } | undefined;

function positiveInteger(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function retention(): ResponseRetention {
  return {
    ttlMs: positiveInteger("CODEX_CHATGPT_WEB_RESPONSE_TTL_MS", 60 * 60 * 1000),
    maxResponses: positiveInteger("CODEX_CHATGPT_WEB_RESPONSE_MAX_COUNT", 1000),
    maxBytes: positiveInteger("CODEX_CHATGPT_WEB_RESPONSE_MAX_BYTES", 64 * 1024 * 1024),
  };
}

function store(): ResponseStateStore {
  const home = getConfigDir();
  if (active?.home === home) return active.store;
  flushResponseState();
  let instance: ResponseStateStore;
  try {
    instance = new ResponseStateStore(
      join(home, "responses-state.sqlite"),
      retention(),
      join(home, "responses-state.json"),
    );
  } catch {
    // Preserve best-effort continuation within this process if disk is unavailable.
    // Missing history still triggers the server's existing explicit continuation error.
    console.warn("[codex-chatgpt-web] response state unavailable on disk; using an in-memory continuation cache");
    instance = new ResponseStateStore(":memory:", retention());
  }
  active = { home, store: instance };
  return instance;
}

/** Transactions commit on write. Closing releases SQLite handles and checkpoints the WAL. */
export function flushResponseState(): void {
  const previous = active;
  active = undefined;
  if (previous) {
    try { previous.store.close(); }
    catch { console.warn("[codex-chatgpt-web] could not close response state"); }
  }
}

function inputItems(input: unknown): unknown[] {
  if (input === undefined) return [];
  if (Array.isArray(input)) return input;
  if (typeof input === "string") return [{ role: "user", content: input }];
  return [input];
}

export function expandPreviousResponseInput(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const request = body as Record<string, unknown>;
  const previousId = typeof request.previous_response_id === "string" ? request.previous_response_id : undefined;
  if (!previousId) return body;
  try {
    const instance = store();
    const previous = instance.readHistory(previousId);
    if (!previous) return body;
    const expanded = { ...request, input: [...previous.items, ...inputItems(request.input)] };
    replayedHistory.set(expanded, { store: instance, history: previous });
    return expanded;
  } catch {
    console.warn("[codex-chatgpt-web] could not read response continuation state");
    return body;
  }
}

/** Number of leading input items restored for this exact expanded request. */
export function previousResponseReplayPrefixLength(body: unknown): number {
  if (!body || typeof body !== "object" || Array.isArray(body)) return 0;
  return replayedHistory.get(body)?.history.serialized.length ?? 0;
}

/** Cache completed and max-output-token partial responses, preserving the previous API. */
export function rememberResponseState(
  requestBody: unknown,
  response: { id?: unknown; output?: unknown; status?: unknown; incomplete_details?: unknown },
  opts?: { force?: boolean },
): void {
  if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody)) return;
  const request = requestBody as Record<string, unknown>;
  if (request.store === false && !opts?.force) return;
  if (typeof response.id !== "string" || !Array.isArray(response.output)) return;
  if (response.status === "incomplete") {
    const details = response.incomplete_details;
    if (!details || typeof details !== "object" || Array.isArray(details)
      || (details as { reason?: unknown }).reason !== "max_output_tokens") return;
  } else if (response.status !== undefined && response.status !== "completed") return;

  try {
    const instance = store();
    const previous = replayedHistory.get(requestBody);
    instance.write(response.id, [...inputItems(request.input), ...response.output], Date.now(),
      previous?.store === instance ? previous.history : undefined);
  } catch {
    console.warn("[codex-chatgpt-web] could not persist response continuation state");
  }
}
