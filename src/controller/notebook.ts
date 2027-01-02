import type { EventLog } from "./eventlog.ts";

/**
 * An agent's notebook as it last left it. Earlier versions stay in the log.
 * Before notebooks could be rewritten, notes were kept one by one; an agent that
 * has not rewritten its notebook yet finds those old notes in it.
 */
export function notebookOf(log: EventLog, agentId: string): string {
  const latest = log.events({ types: ["notebook.written"], actor: agentId }).at(-1);
  if (latest) return latest.payload.text;
  return log.events({ types: ["note.written"], actor: agentId })
    .map((e) => `[${e.ts.slice(0, 10)}] ${e.payload.text}`).join("\n\n");
}
