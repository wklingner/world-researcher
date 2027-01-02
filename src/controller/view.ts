import type { Author, BoardMessage } from "../board/board.ts";
import type { Config, Participant } from "./config.ts";
import { sha256, type EventLog } from "./eventlog.ts";

export type Sender = { kind: "agent" | "researcher"; name: string };

/** Who wrote a message, or null for anyone outside the experiment. */
export function classify(author: Author, config: Config): Sender | null {
  if (author.kind === "Bot") {
    const p = config.participants.find((x) => x.githubAppSlug === author.login);
    return p ? { kind: "agent", name: p.id } : null;
  }
  if (author.kind === "User" && config.experiment.researcherLogins.includes(author.login))
    return { kind: "researcher", name: author.login };
  return null;
}

/** Messages as first recorded. Later edits on GitHub are logged but do not rewrite this. */
export function recordedMessages(log: EventLog): (BoardMessage & { sender: Sender })[] {
  const seen = new Map<string, BoardMessage & { sender: Sender }>();
  for (const e of log.events({ types: ["board.observed", "post.published"] }))
    if (!seen.has(e.payload.message.id)) seen.set(e.payload.message.id, { ...e.payload.message, sender: e.payload.sender });
  return [...seen.values()];
}

/**
 * The board as one agent sees it. Threads the test agent took part in belong to
 * testing, so participants never see them.
 */
export function visibleMessages(log: EventLog, config: Config, agent: Participant) {
  const all = recordedMessages(log);
  if (agent.role === "test") return all;
  const testers = new Set(config.participants.filter((p) => p.role === "test").map((p) => p.id));
  const testThreads = new Set(all.filter((m) => m.sender.kind === "agent" && testers.has(m.sender.name)).map((m) => m.threadId));
  return all.filter((m) => !testThreads.has(m.threadId));
}

/** Compares GitHub with the log: records new, excluded, altered and missing messages. */
export function syncBoard(log: EventLog, config: Config, runId: string, current: BoardMessage[]) {
  const known = new Map(recordedMessages(log).map((m) => [m.id, m]));
  // Latest state already reported per message, so each change is logged once.
  const reported = new Map<string, string>();
  for (const e of log.events({ types: ["board.excluded", "board.altered", "board.missing"] }))
    reported.set(e.payload.id, e.payload.state);
  const report = (type: string, id: string, state: string, extra: object) => {
    if (reported.get(id) !== state) log.append(type, "board", runId, { id, state, ...extra });
  };

  const excludedThreads = new Set(
    current.filter((m) => m.opening && !classify(m.author, config)).map((m) => m.threadId));
  for (const m of current) {
    const sender = classify(m.author, config);
    const bodySha = sha256(m.body);
    const old = known.get(m.id);
    if (old) {
      const originalSha = sha256(old.body);
      if (bodySha !== originalSha || reported.has(m.id)) {
        report("board.altered", m.id, bodySha, { url: m.url, body: m.body, matchesOriginal: bodySha === originalSha });
      }
    } else if (!sender || excludedThreads.has(m.threadId)) {
      report("board.excluded", m.id, bodySha, { url: m.url, author: m.author, reason: sender ? "thread opened by an outsider" : "author is not part of the experiment" });
    } else {
      log.append("board.observed", sender.kind === "researcher" ? "researcher" : sender.name, runId, { message: m, sender });
    }
  }
  const present = new Set(current.map((m) => m.id));
  for (const m of known.values()) if (!present.has(m.id)) report("board.missing", m.id, "missing", { url: m.url });
}
