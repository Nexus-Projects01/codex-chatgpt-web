import { Database } from "bun:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import type { AdapterEvent } from "../../types";
import { MAX_CHATGPT_WEB_TURN_RETRIES } from "./retry-policy";

export interface ExecutionJournalRetention {
  ttlMs: number;
  maxExecutions: number;
  maxReplayBytes: number;
}

const defaults: ExecutionJournalRetention = {
  ttlMs: 7 * 24 * 60 * 60 * 1000,
  maxExecutions: 2048,
  maxReplayBytes: 64 * 1024 * 1024,
};

type State = "started" | "tools" | "retryable" | "compacted" | "terminal";
type ExecutionRow = {
  state: State;
  round_id: string | null;
  compaction_hash: string | null;
  terminal_final: number;
  attempts: number;
  generation: number;
  updated_at: number;
};

export type ExecutionRecovery =
  | { kind: "missing" }
  | { kind: "replay"; events: AdapterEvent[] }
  | { kind: "interrupted"; pendingCallIds: string[] }
  | { kind: "retryable" }
  | { kind: "terminal_unavailable" };

/**
 * Durable evidence, not a resurrected browser session. Only terminal rounds
 * without tool invocations can be replayed. Uncertain external effects retain
 * their identities even after the replay payload has expired.
 */
export class ChatGptExecutionJournal {
  private readonly db: Database;

  constructor(path: string, private readonly retention = defaults) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true, strict: true });
    try {
      if (path !== ":memory:") {
        try { chmodSync(path, 0o600); } catch { /* Windows ACLs are managed separately. */ }
      }
      this.db.exec("PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS executions (
          id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('started','tools','retryable','compacted','terminal')),
          round_id TEXT, compaction_hash TEXT, terminal_final INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 1, generation INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS executions_updated_at ON executions(updated_at);
        CREATE TABLE IF NOT EXISTS calls (
          execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
          id TEXT NOT NULL, result_received INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(execution_id, id)
        );
        CREATE TABLE IF NOT EXISTS execution_aliases (
          alias TEXT PRIMARY KEY, execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS execution_replays (
          execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
          round_id TEXT NOT NULL, events TEXT NOT NULL, bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY(execution_id, round_id)
        );
      `);
      this.db.transaction(() => this.prune(Date.now())).immediate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private root(id: string): string {
    return this.db.query<{ execution_id: string }, [string]>(
      "SELECT execution_id FROM execution_aliases WHERE alias = ?"
    ).get(id)?.execution_id ?? id;
  }

  private row(id: string): ExecutionRow | null {
    return this.db.query<ExecutionRow, [string]>(
      "SELECT state, round_id, compaction_hash, terminal_final, attempts, generation, updated_at FROM executions WHERE id = ?"
    ).get(id);
  }

  private pending(id: string): string[] {
    return this.db.query<{ id: string }, [string]>(
      "SELECT id FROM calls WHERE execution_id = ? AND result_received = 0 ORDER BY rowid"
    ).all(id).map(call => call.id);
  }

  recover(id: string, roundId: string, now = Date.now(), compactionHash?: string): ExecutionRecovery {
    return this.db.transaction((): ExecutionRecovery => {
      id = this.root(id);
      const row = this.row(id);
      if (!row) return { kind: "missing" };
      const expired = row.updated_at < now - this.retention.ttlMs;
      const pendingCallIds = this.pending(id);
      if (expired && ((row.state === "terminal" && pendingCallIds.length === 0) || row.state === "retryable")) {
        return { kind: "missing" };
      }
      const replay = this.db.query<{ events: string }, [string, string, number]>(
        "SELECT events FROM execution_replays WHERE execution_id = ? AND round_id = ? AND updated_at >= ?"
      ).get(id, roundId, now - this.retention.ttlMs);
      if (replay) return { kind: "replay", events: JSON.parse(replay.events) as AdapterEvent[] };
      if (row.state === "terminal") return { kind: "terminal_unavailable" };
      if (row.state === "retryable" && row.round_id === roundId) return { kind: "retryable" };
      if (row.state === "compacted" && compactionHash && row.compaction_hash === compactionHash) return { kind: "retryable" };
      return { kind: "interrupted", pendingCallIds };
    })();
  }

  isActive(id: string, compactionHash?: string): boolean {
    const row = this.row(this.root(id));
    return (row?.state === "started" || row?.state === "tools")
      && (row.compaction_hash === null || row.compaction_hash === compactionHash);
  }

  canPublishPreservedFinal(id: string, compactionHash?: string): boolean {
    const row = this.row(this.root(id));
    return !!compactionHash && row?.state === "terminal" && row.terminal_final === 1
      && row.compaction_hash === compactionHash;
  }

  /** Atomically claim a new physical execution before starting it. */
  claim(id: string, now = Date.now(), retryRoundId?: string, compactionHash?: string): boolean {
    return this.db.transaction(() => {
      this.prune(now);
      id = this.root(id);
      const existing = this.row(id);
      if (existing) {
        if (existing.state === "compacted" && compactionHash && existing.compaction_hash === compactionHash) {
          this.db.query("UPDATE executions SET state = 'started', round_id = NULL, compaction_hash = NULL, terminal_final = 0, generation = generation + 1, updated_at = ? WHERE id = ?")
            .run(now, id);
          return true;
        }
        if (existing.state !== "retryable" || existing.round_id !== retryRoundId
          || existing.attempts > MAX_CHATGPT_WEB_TURN_RETRIES) return false;
        this.db.query("UPDATE executions SET state = 'started', round_id = NULL, attempts = attempts + 1, updated_at = ? WHERE id = ?")
          .run(now, id);
        return true;
      }
      const count = this.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM executions").get()!.count;
      if (count >= this.retention.maxExecutions) throw new Error("ChatGPT execution journal is full");
      this.db.query("INSERT INTO executions(id, state, updated_at) VALUES (?, 'started', ?)").run(id, now);
      return true;
    }).immediate();
  }

  /** Record identities before exposing a new batch. The transaction rejects duplicate calls. */
  recordToolBatch(id: string, callIds: readonly string[], now = Date.now()): void {
    if (callIds.length === 0) throw new Error("Empty tool batch");
    this.db.transaction(() => {
      id = this.root(id);
      this.requireActive(id);
      const count = this.db.query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM calls WHERE execution_id = ?"
      ).get(id)!.count;
      if (count + callIds.length > 4096) throw new Error("Execution tool identity limit exceeded");
      for (const callId of callIds) {
        if (!callId || callId.length > 1024) throw new Error("Invalid tool call identity");
        this.db.query("INSERT INTO calls(execution_id, id) VALUES (?, ?)").run(id, callId);
      }
      this.db.query("UPDATE executions SET state = 'tools', updated_at = ? WHERE id = ?").run(now, id);
    }).immediate();
  }

  /** A received result is evidence only; no tool payload or live capability is persisted. */
  recordResult(id: string, callId: string, now = Date.now()): boolean {
    return this.db.transaction(() => {
      id = this.root(id);
      this.requireActive(id);
      const result = this.db.query(
        "UPDATE calls SET result_received = 1 WHERE execution_id = ? AND id = ? AND result_received = 0"
      ).run(id, callId);
      if (!result.changes) return false;
      this.db.query("UPDATE executions SET updated_at = ? WHERE id = ?").run(now, id);
      return true;
    }).immediate();
  }

  /**
   * Called only after the adapter classified a failure as retryable. A canonical
   * result for every dispatched call is mandatory, including late results that
   * reached Codex but could not reach the retired browser.
   */
  prepareRetry(id: string, roundId: string, canonicalCallIds: readonly string[], now = Date.now()): boolean {
    return this.db.transaction(() => {
      id = this.root(id);
      const row = this.requireActive(id);
      const canonical = new Set(canonicalCallIds);
      if (row.attempts > MAX_CHATGPT_WEB_TURN_RETRIES || this.pending(id).some(call => !canonical.has(call))) return false;
      this.db.query("UPDATE calls SET result_received = 1 WHERE execution_id = ?").run(id);
      this.db.query("UPDATE executions SET state = 'retryable', round_id = ?, updated_at = ? WHERE id = ?")
        .run(roundId, now, id);
      return true;
    }).immediate();
  }

  /**
   * Record a completed native compaction only after the old physical browser
   * owner settled. The exact summary, rather than a changed prompt alone,
   * authorizes the replacement. Preserve old call IDs across the new epoch.
   */
  authorizeCompaction(id: string, alias: string, summaryHash: string, preserveFinal: boolean,
    canonicalCallIds: readonly string[], now = Date.now()): boolean {
    return this.db.transaction(() => {
      id = this.root(id);
      const row = this.row(id);
      if (!row || row.state === "compacted" || row.state === "retryable") return false;
      if (preserveFinal && row.state === "terminal" && row.terminal_final !== 1) return false;
      const canonical = new Set(canonicalCallIds);
      if (this.pending(id).some(call => !canonical.has(call))) return false;
      if (alias !== id && this.root(alias) !== id) {
        if (this.row(alias) || this.root(alias) !== alias) throw new Error("Execution compaction alias is already owned");
        const count = this.db.query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM execution_aliases WHERE execution_id = ?"
        ).get(id)!.count;
        if (count >= 64) throw new Error("Execution compaction alias limit exceeded");
        this.db.query("INSERT INTO execution_aliases(alias, execution_id) VALUES (?, ?)").run(alias, id);
      }
      this.db.query("UPDATE calls SET result_received = 1 WHERE execution_id = ?").run(id);
      this.db.query("UPDATE executions SET state = ?, round_id = NULL, compaction_hash = ?, updated_at = ? WHERE id = ?")
        .run(preserveFinal ? row.state : "compacted", summaryHash, now, id);
      return true;
    }).immediate();
  }

  /** Only release when the caller has proven that the initial submission never started. */
  releaseUnsubmitted(id: string): boolean {
    return this.db.transaction(() => {
      id = this.root(id);
      return this.db.query(`DELETE FROM executions WHERE id = ? AND state = 'started'
        AND attempts = 1 AND generation = 1 AND compaction_hash IS NULL
        AND NOT EXISTS (SELECT 1 FROM calls WHERE execution_id = executions.id)
        AND NOT EXISTS (SELECT 1 FROM execution_aliases WHERE execution_id = executions.id)
        AND NOT EXISTS (SELECT 1 FROM execution_replays WHERE execution_id = executions.id)`).run(id).changes === 1;
    }).immediate();
  }

  finish(id: string, roundId: string, events: readonly AdapterEvent[], now = Date.now(), compactionHash?: string): void {
    const last = events.at(-1);
    const final = last?.type === "done" && last.stopReason === "stop" && last.endTurn === true;
    const failure = last?.type === "error" && last.retryable === false;
    const hasTools = events.some(event => event.type.startsWith("tool_call_"));
    if ((!final && !failure) || (final && hasTools)) {
      throw new Error("Only terminal rounds without tool invocations are durable replay candidates");
    }
    const json = JSON.stringify(events);
    const bytes = Buffer.byteLength(json);
    this.db.transaction(() => {
      id = this.root(id);
      const row = this.row(id);
      if (!row) throw new Error("ChatGPT execution is not active");
      if (row.state === "terminal") {
        if (!final || !this.canPublishPreservedFinal(id, compactionHash)) throw new Error("ChatGPT execution is already terminal");
      } else {
        this.requireActive(id);
        if (row.compaction_hash !== null && row.compaction_hash !== compactionHash) {
          throw new Error("The exact compacted summary is required to publish a preserved response");
        }
      }
      if (final && this.pending(id).length > 0) throw new Error("Cannot complete an execution with unresolved tool calls");
      const retain = !hasTools && bytes <= this.retention.maxReplayBytes;
      if (retain) {
        this.db.query("INSERT INTO execution_replays(execution_id, round_id, events, bytes, updated_at) VALUES (?, ?, ?, ?, ?)")
          .run(id, roundId, json, bytes, now);
      }
      this.db.query(`
        UPDATE executions SET state = 'terminal', round_id = NULL, compaction_hash = ?,
          terminal_final = ?, updated_at = ? WHERE id = ?
      `).run(row.compaction_hash === compactionHash ? null : row.compaction_hash, final ? 1 : 0, now, id);
      this.prune(now);
    }).immediate();
  }

  private requireActive(id: string): ExecutionRow {
    const row = this.row(id);
    if (!row || (row.state !== "started" && row.state !== "tools")) throw new Error("ChatGPT execution is not active");
    return row;
  }

  private prune(now: number): void {
    const cutoff = now - this.retention.ttlMs;
    this.db.query("DELETE FROM execution_replays WHERE updated_at < ?").run(cutoff);
    // Uncertain external effects cannot become safe to repeat merely by aging out.
    this.db.query(`DELETE FROM executions WHERE updated_at < ?
      AND (state = 'retryable' OR (state = 'terminal' AND NOT EXISTS
        (SELECT 1 FROM calls WHERE execution_id = executions.id AND result_received = 0)))`).run(cutoff);
    let bytes = this.db.query<{ bytes: number }, []>("SELECT COALESCE(SUM(bytes), 0) AS bytes FROM execution_replays").get()!.bytes;
    while (bytes > this.retention.maxReplayBytes) {
      const oldest = this.db.query<{ rowid: number; bytes: number }, []>(
        "SELECT rowid, bytes FROM execution_replays ORDER BY updated_at, rowid LIMIT 1"
      ).get()!;
      this.db.query("DELETE FROM execution_replays WHERE rowid = ?").run(oldest.rowid);
      bytes -= oldest.bytes;
    }
  }

  close(): void {
    this.db.close();
  }
}
