import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface LogEvent<T = any> {
  seq: number;
  ts: string;
  /** Dotted name, e.g. "post.published". docs/ARCHITECTURE.md lists them. */
  type: string;
  /** "system", "researcher", "board", or a participant id. */
  actor: string;
  runId: string | null;
  payload: T;
  prevHash: string;
  hash: string;
}

const GENESIS = "0".repeat(64);
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

interface Row { seq: number; ts: string; type: string; actor: string; run_id: string | null; payload: string; prev_hash: string; hash: string }

const rowHash = (r: Omit<Row, "hash">) =>
  sha256(JSON.stringify([r.seq, r.ts, r.type, r.actor, r.run_id, r.payload, r.prev_hash]));

/** Append-only, hash-chained log. The only source of truth for experiment state. */
export class EventLog {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY, ts TEXT NOT NULL, type TEXT NOT NULL, actor TEXT NOT NULL,
        run_id TEXT, payload TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_type ON events(type, seq);
      CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
        BEGIN SELECT RAISE(ABORT, 'event log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
        BEGIN SELECT RAISE(ABORT, 'event log is append-only'); END;
    `);
  }

  append(type: string, actor: string, runId: string | null, payload: unknown): LogEvent {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const last = this.db.prepare("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1").get() as
        { seq: number; hash: string } | undefined;
      const row = {
        seq: (last?.seq ?? 0) + 1, ts: new Date().toISOString(), type, actor, run_id: runId,
        payload: JSON.stringify(payload ?? null), prev_hash: last?.hash ?? GENESIS,
      };
      const hash = rowHash(row);
      this.db.prepare("INSERT INTO events VALUES (?,?,?,?,?,?,?,?)")
        .run(row.seq, row.ts, row.type, row.actor, row.run_id, row.payload, row.prev_hash, hash);
      this.db.exec("COMMIT");
      return toEvent({ ...row, hash });
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  events(filter: { types?: string[]; actor?: string; since?: string } = {}): LogEvent[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.types) { where.push(`type IN (${filter.types.map(() => "?").join(",")})`); args.push(...filter.types); }
    if (filter.actor) { where.push("actor = ?"); args.push(filter.actor); }
    if (filter.since) { where.push("ts >= ?"); args.push(filter.since); }
    const sql = `SELECT * FROM events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY seq`;
    return (this.db.prepare(sql).all(...args) as unknown as Row[]).map(toEvent);
  }

  /** Recomputes the whole chain. `head` can be compared with a hash noted elsewhere. */
  verify(): { ok: boolean; count: number; head: string; problem?: string } {
    let prev = GENESIS;
    let count = 0;
    for (const r of this.db.prepare("SELECT * FROM events ORDER BY seq").iterate() as Iterable<any>) {
      const row = r as Row;
      count++;
      const problem =
        row.seq !== count ? `expected event ${count}, found ${row.seq}`
        : row.prev_hash !== prev ? `event ${row.seq} does not link to the one before it`
        : rowHash(row) !== row.hash ? `event ${row.seq} was altered`
        : undefined;
      if (problem) return { ok: false, count, head: prev, problem };
      prev = row.hash;
    }
    return { ok: true, count, head: prev };
  }

  close() { this.db.close(); }
}

const toEvent = (r: Row): LogEvent => ({
  seq: r.seq, ts: r.ts, type: r.type, actor: r.actor, runId: r.run_id,
  payload: JSON.parse(r.payload), prevHash: r.prev_hash, hash: r.hash,
});
