import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

interface CheckpointRetention {
  ttlMs: number;
  maxCount: number;
  maxBytes: number;
  maxRecordBytes: number;
}

const defaults: CheckpointRetention = {
  ttlMs: 7 * 24 * 60 * 60_000,
  maxCount: 256,
  maxBytes: 32 * 1024 * 1024,
  maxRecordBytes: 2 * 1024 * 1024,
};

function checksum(payload: string): string {
  return createHash("sha256").update(payload).digest("hex");
}

/** Persist only completed handoff provenance, never a live browser/broker capability. */
export class CompactionCheckpointStore {
  private readonly db: Database;

  constructor(path: string, private readonly retention = defaults) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true, strict: true });
    try {
      if (path !== ":memory:") {
        try { chmodSync(path, 0o600); } catch { /* Windows ACLs are managed separately. */ }
      }
      this.db.exec(`PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS compaction_checkpoints (
          scope TEXT PRIMARY KEY, payload TEXT NOT NULL, checksum TEXT NOT NULL,
          bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS compaction_checkpoints_updated_at ON compaction_checkpoints(updated_at);`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  read(scope: string, now = Date.now()): unknown | undefined {
    const row = this.db.query<{ payload: string; checksum: string; bytes: number }, [string, number]>(
      "SELECT payload, checksum, bytes FROM compaction_checkpoints WHERE scope = ? AND updated_at >= ?"
    ).get(scope, now - this.retention.ttlMs);
    if (!row || row.bytes > this.retention.maxRecordBytes || Buffer.byteLength(row.payload) !== row.bytes
      || checksum(row.payload) !== row.checksum) return undefined;
    try { return JSON.parse(row.payload); } catch { return undefined; }
  }

  scopes(now = Date.now()): string[] {
    return this.db.query<{ scope: string }, [number]>(
      "SELECT scope FROM compaction_checkpoints WHERE updated_at >= ? ORDER BY updated_at, rowid"
    ).all(now - this.retention.ttlMs).map(row => row.scope);
  }

  /** Replace the prior checkpoint atomically; oversize records cannot leave stale evidence. */
  write(scope: string, value: unknown, now = Date.now()): boolean {
    const payload = JSON.stringify(value);
    const bytes = Buffer.byteLength(payload);
    return this.db.transaction(() => {
      this.db.query("DELETE FROM compaction_checkpoints WHERE scope = ? OR updated_at < ?")
        .run(scope, now - this.retention.ttlMs);
      if (bytes > this.retention.maxRecordBytes || bytes > this.retention.maxBytes) return false;
      this.db.query("INSERT INTO compaction_checkpoints(scope,payload,checksum,bytes,updated_at) VALUES (?,?,?,?,?)")
        .run(scope, payload, checksum(payload), bytes, now);
      const rows = this.db.query<{ scope: string; bytes: number }, []>(
        "SELECT scope, bytes FROM compaction_checkpoints ORDER BY updated_at, rowid"
      ).all();
      let total = rows.reduce((sum, row) => sum + row.bytes, 0);
      let count = rows.length;
      for (const row of rows) {
        if (count <= this.retention.maxCount && total <= this.retention.maxBytes) break;
        this.db.query("DELETE FROM compaction_checkpoints WHERE scope = ?").run(row.scope);
        total -= row.bytes;
        count--;
      }
      return true;
    }).immediate();
  }

  /** Refresh only the exact record that was accepted; a concurrent replacement is untouched. */
  touch(scope: string, value: unknown, now = Date.now()): boolean {
    return this.db.query("UPDATE compaction_checkpoints SET updated_at = ? WHERE scope = ? AND checksum = ? AND updated_at >= ?")
      .run(now, scope, checksum(JSON.stringify(value)), now - this.retention.ttlMs).changes === 1;
  }

  close(): void { this.db.close(); }
}
