import type { Config } from "./config.ts";
import type { EventLog, LogEvent } from "./eventlog.ts";
import { spentToday } from "./broker.ts";
import { notebookOf } from "./notebook.ts";

const DAY = 86_400_000;
const money = (n: number) => `$${n.toFixed(2)}`;
const oneLine = (s: string, max = 160) => s.replace(/\s+/g, " ").trim().slice(0, max);

/** A plain-text summary of the log for the researchers. Changes nothing. */
export function statusReport(log: EventLog, config: Config, now = new Date()): string {
  const since = new Date(now.getTime() - 7 * DAY).toISOString();
  const events = log.events({ since });
  const of = (type: string, list: LogEvent[] = events) => list.filter((e) => e.type === type);
  const cost = (list: LogEvent[]) => of("model.response", list).reduce((sum, e) => sum + e.payload.usd, 0);

  // A failure inside a round is logged by the cycle and again by the round: count it once.
  const roundFailures = of("round.agent_failed");
  const inRound = new Set(roundFailures.map((e) => e.seq - 1));
  const failures = [
    ...roundFailures.map((e) => ({ seq: e.seq, ts: e.ts, agent: e.payload.agentId as string, error: String(e.payload.error) })),
    ...of("cycle.failed").filter((e) => !inRound.has(e.seq)).map((e) => ({ seq: e.seq, ts: e.ts, agent: e.actor, error: String(e.payload.error) })),
  ].sort((a, b) => a.seq - b.seq);

  const lines = ["Last 7 days, times in UTC. Amounts are API prices; a subscription is not charged.", ""];
  const row = (...c: (string | number)[]) => lines.push(c.map((x, i) => i ? String(x).padStart(10) : String(x).padEnd(10)).join(""));
  row("agent", "woken", "failed", "no budget", "posts", "silent", "notebook", "used");
  for (const id of config.experiment.activeAgents) {
    const mine = events.filter((e) => e.actor === id);
    const done = of("cycle.completed", mine);
    const ran = done.filter((e) => e.payload.modelCalls > 0);
    row(id, ran.length, failures.filter((f) => f.agent === id).length, done.length - ran.length,
      of("post.published", mine).length, ran.filter((e) => e.payload.silent).length,
      `${notebookOf(log, id).length} ch`, money(cost(mine)));
  }
  lines.push("", `Used today: ${money(spentToday(log, now))} of the ${money(config.experiment.constitution.maxUsdPerDay)} daily limit. 7 days: ${money(cost(events))}.`,
    `Observer, not in that limit: ${money(of("review.completed").reduce((sum, e) => sum + e.payload.usd, 0))} in 7 days.`);

  const night = log.events({ types: ["sleeprun.ended"] }).at(-1);
  if (night) lines.push(`Last sleeprun: ended ${night.ts.slice(0, 16)}, ${night.payload.reason}; ${night.payload.rounds} round(s), ${night.payload.posts} post(s), ${money(night.payload.usd)}, not in the daily limit.`);
  const last = log.events({ types: ["round.started"] }).at(-1);
  lines.push(`Last round: ${last ? `${last.ts.slice(0, 16)}, order ${last.payload.order.join(", ")}` : "none yet"}`);
  const problems = of("problem.reported");
  lines.push("", `Problems reported by agents: ${problems.length || "none"}`);
  for (const p of problems.slice(-3)) lines.push(`  ${p.ts.slice(0, 16)}  ${p.actor}: ${oneLine(p.payload.text)}`);
  lines.push(`Failures: ${failures.length || "none"}`);
  for (const f of failures.slice(-3)) lines.push(`  ${f.ts.slice(0, 16)}  ${f.agent}: ${oneLine(f.error)}`);
  return lines.join("\n");
}
