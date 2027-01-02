import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EventLog } from "../controller/eventlog.ts";

const KEEP = 30;

/** Writes a checked copy of the whole log, one per day, and keeps the newest 30. */
export function backup(log: EventLog, dir: string, now = new Date()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `events-${now.toISOString().slice(0, 10)}.db`);
  const tmp = `${path}.tmp`;
  rmSync(tmp, { force: true });
  log.db.prepare("VACUUM INTO ?").run(tmp);
  chmodSync(tmp, 0o600);
  const copy = new EventLog(tmp);
  const v = copy.verify();
  copy.db.exec("PRAGMA journal_mode = DELETE"); // leaves a single file
  copy.close();
  if (!v.ok) { rmSync(tmp); throw new Error(`the copy is damaged: ${v.problem}`); }
  if (existsSync(path)) rmSync(path);
  renameSync(tmp, path);
  const old = readdirSync(dir).filter((f) => /^events-\d{4}-\d\d-\d\d\.db$/.test(f)).sort().slice(0, -KEEP);
  for (const f of old) rmSync(join(dir, f));
  return path;
}
