import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface ResponseRetention {
  ttlMs: number;
  maxResponses: number;
  maxBytes: number;
}

interface ResponseRow {
  head: number;
  item_count: number;
  created_at: number;
}
interface NodeRow {
  parent: number;
  digest: string;
  refs: number;
}

export interface ResponseHistory {
  id: string;
  head: number;
  items: unknown[];
  serialized: string[];
}

const digestOf = (json: string) => createHash("sha256").update(json).digest("hex");

/**
 * Immutable, shared history prefixes. A response owns a head; each node owns
 * its parent and content. Reference counts retain ancestors of live heads,
 * even after their original response IDs expire. All mutations are atomic.
 */
export class ResponseStateStore {
  private readonly db: Database;

  constructor(path: string, private readonly retention: ResponseRetention, legacyPath?: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      try { chmodSync(dirname(path), 0o700); } catch { /* Windows ACLs are managed separately. */ }
    }
    this.db = new Database(path, { create: true, strict: true });
    try {
      if (path !== ":memory:") {
        try { chmodSync(path, 0o600); } catch { /* Best effort on Windows. */ }
      }
      this.db.exec("PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS payloads (
          digest TEXT PRIMARY KEY, json TEXT NOT NULL, size_bytes INTEGER NOT NULL,
          refs INTEGER NOT NULL CHECK(refs >= 0)
        );
        CREATE TABLE IF NOT EXISTS nodes (
          id INTEGER PRIMARY KEY AUTOINCREMENT, parent INTEGER NOT NULL,
          digest TEXT NOT NULL, refs INTEGER NOT NULL CHECK(refs >= 0),
          UNIQUE(parent, digest)
        );
        CREATE TABLE IF NOT EXISTS responses (
          id TEXT PRIMARY KEY, head INTEGER NOT NULL,
          item_count INTEGER NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS responses_created_at ON responses(created_at);
      `);
      if (legacyPath) this.importLegacy(legacyPath);
      this.db.transaction(() => this.prune(Date.now())).immediate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private response(id: string): ResponseRow | null {
    return this.db.query<ResponseRow, [string]>(
      "SELECT head, item_count, created_at FROM responses WHERE id = ?"
    ).get(id);
  }

  read(id: string, now = Date.now()): unknown[] | undefined {
    return this.readHistory(id, now)?.items;
  }

  readHistory(id: string, now = Date.now()): ResponseHistory | undefined {
    return this.db.transaction(() => {
      const row = this.response(id);
      if (!row || now - row.created_at > this.retention.ttlMs) return undefined;
      if (row.head === 0) return row.item_count === 0 ? { id, head: 0, items: [], serialized: [] } : undefined;
      const records = this.db.query<{ json: string }, [number]>(`
        WITH RECURSIVE chain(id, parent, digest, depth) AS (
          SELECT id, parent, digest, 0 FROM nodes WHERE id = ?
          UNION ALL
          SELECT n.id, n.parent, n.digest, c.depth + 1
          FROM nodes n JOIN chain c ON n.id = c.parent
        )
        SELECT p.json FROM chain c JOIN payloads p ON p.digest = c.digest
        ORDER BY c.depth DESC
      `).all(row.head);
      if (records.length !== row.item_count) return undefined;
      const serialized = records.map(record => record.json);
      return { id, head: row.head, items: serialized.map(json => JSON.parse(json)), serialized };
    })();
  }

  private retainNode(id: number): void {
    if (id) this.db.query("UPDATE nodes SET refs = refs + 1 WHERE id = ?").run(id);
  }

  private releaseNode(id: number): void {
    while (id) {
      const node = this.db.query<NodeRow, [number]>(
        "SELECT parent, digest, refs FROM nodes WHERE id = ?"
      ).get(id);
      if (!node || node.refs < 1) throw new Error("Invalid history node reference count");
      if (node.refs > 1) {
        this.db.query("UPDATE nodes SET refs = refs - 1 WHERE id = ?").run(id);
        return;
      }
      this.db.query("DELETE FROM nodes WHERE id = ?").run(id);
      this.db.query("UPDATE payloads SET refs = refs - 1 WHERE digest = ?").run(node.digest);
      this.db.query("DELETE FROM payloads WHERE digest = ? AND refs = 0").run(node.digest);
      id = node.parent;
    }
  }

  private append(parent: number, item: unknown): number {
    const json = JSON.stringify(item) ?? "null";
    const digest = digestOf(json);
    const existing = this.db.query<{ id: number }, [number, string]>(
      "SELECT id FROM nodes WHERE parent = ? AND digest = ?"
    ).get(parent, digest);
    if (existing) return existing.id;
    this.db.query("INSERT OR IGNORE INTO payloads(digest, json, size_bytes, refs) VALUES (?, ?, ?, 0)")
      .run(digest, json, Buffer.byteLength(json));
    this.db.query("UPDATE payloads SET refs = refs + 1 WHERE digest = ?").run(digest);
    const inserted = this.db.query<{ id: number }, [number, string]>(
      "INSERT INTO nodes(parent, digest, refs) VALUES (?, ?, 0) RETURNING id"
    ).get(parent, digest);
    if (!inserted) throw new Error("Could not append history node");
    this.retainNode(parent);
    return inserted.id;
  }

  private save(id: string, items: unknown[], createdAt: number, previous?: ResponseHistory): void {
    const old = this.response(id);
    let head = 0;
    let start = 0;
    if (previous && items.length >= previous.serialized.length) {
      const parent = this.response(previous.id);
      // The parent may have expired, been replaced, or been pruned during a turn.
      // Compare the actual serialized prefix to guard against mutations by callers.
      if (parent && parent.head === previous.head && parent.item_count === previous.serialized.length
        && createdAt - parent.created_at <= this.retention.ttlMs
        && previous.serialized.every((json, index) => (JSON.stringify(items[index]) ?? "null") === json)) {
        head = parent.head;
        start = parent.item_count;
      }
    }
    for (let index = start; index < items.length; index++) head = this.append(head, items[index]);
    this.retainNode(head);
    this.db.query(`
      INSERT INTO responses(id, head, item_count, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET head=excluded.head,
        item_count=excluded.item_count, created_at=excluded.created_at
    `).run(id, head, items.length, createdAt);
    if (old) this.releaseNode(old.head);
  }

  write(id: string, items: unknown[], createdAt = Date.now(), previous?: ResponseHistory): void {
    this.db.transaction(() => {
      this.save(id, items, createdAt, previous);
      this.prune(createdAt);
    }).immediate();
  }

  private remove(id: string, head: number): void {
    this.db.query("DELETE FROM responses WHERE id = ?").run(id);
    this.releaseNode(head);
  }

  private prune(now: number): void {
    const expired = this.db.query<{ id: string; head: number }, [number]>(
      "SELECT id, head FROM responses WHERE created_at < ?"
    ).all(now - this.retention.ttlMs);
    for (const row of expired) this.remove(row.id, row.head);

    let count = this.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM responses").get()!.count;
    const oldest = () => this.db.query<{ id: string; head: number }, []>(
      "SELECT id, head FROM responses ORDER BY created_at, rowid LIMIT 1"
    ).get();
    const removeOldest = () => {
      const row = oldest();
      if (!row) throw new Error("Missing oldest response");
      this.remove(row.id, row.head);
      count--;
    };
    while (count > this.retention.maxResponses) removeOldest();
    // Preserve the last complete history, even when that single history exceeds
    // the budget, matching the original cache's oversized-entry behavior.
    const bytes = () => this.db.query<{ bytes: number }, []>(
      "SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM payloads"
    ).get()!.bytes;
    while (count > 1 && bytes() > this.retention.maxBytes) removeOldest();
  }

  private importLegacy(path: string): void {
    this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM metadata WHERE key = 'legacy-import-v1'").get()) return;
      if (existsSync(path)) {
        let snapshot: { version?: unknown; states?: unknown };
        try {
          snapshot = JSON.parse(readFileSync(path, "utf8"));
        } catch {
          console.warn("[codex-chatgpt-web] could not read legacy response state; SQLite migration skipped");
          return;
        }
        if (snapshot?.version !== 1 || !Array.isArray(snapshot.states)) return;
        for (const entry of snapshot.states) {
          if (!Array.isArray(entry) || entry.length !== 2) continue;
          const [id, state] = entry;
          if (typeof id !== "string" || !state || !Number.isFinite(state.createdAt)
            || !Array.isArray(state.items) || Date.now() - state.createdAt > this.retention.ttlMs
            || this.response(id)) continue;
          this.save(id, state.items, state.createdAt);
        }
      }
      this.db.query("INSERT INTO metadata(key, value) VALUES ('legacy-import-v1', 'complete')").run();
    }).immediate();
  }

  close(): void {
    this.db.close();
  }
}
