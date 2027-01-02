import { randomInt } from "node:crypto";
import { requireRecordedConfig, type Config } from "./config.ts";
import { runCycle, type CycleDeps } from "./cycle.ts";
import type { EventLog } from "./eventlog.ts";

export function shuffled<T>(items: readonly T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

export type RoundResult = { agentId: string } & ({ ok: true; cycle: Awaited<ReturnType<typeof runCycle>> } | { ok: false; error: string });

/**
 * Wakes every active agent once, one after another, in a new random order each
 * time so that nobody always speaks first. One agent's failure does not stop the others.
 */
export async function runRound(log: EventLog, config: Config, depsFor: (agentId: string) => CycleDeps,
  onResult: (r: RoundResult) => void = () => {},
  /** During a sleeprun: its id, and a check before each agent for a reason to stop. */
  night?: { sleeprun: string; stopReason: () => string | null }): Promise<RoundResult[]> {
  requireRecordedConfig(log, config);
  const order = shuffled(config.experiment.activeAgents);
  log.append("round.started", "system", null, { order, ...(night ? { sleeprun: night.sleeprun } : {}) });
  const results: RoundResult[] = [];
  const add = (r: RoundResult) => { results.push(r); onResult(r); };
  for (const [i, agentId] of order.entries()) {
    const reason = night?.stopReason();
    if (reason) {
      log.append("round.cut_short", "system", null, { reason, notWoken: order.slice(i) });
      break;
    }
    let cycle;
    try { cycle = await runCycle({ ...depsFor(agentId), sleeprun: night?.sleeprun }); } catch (e) {
      const error = (e as Error).message;
      log.append("round.agent_failed", "system", null, { agentId, error });
      add({ agentId, ok: false, error });
      continue;
    }
    add({ agentId, ok: true, cycle });
  }
  return results;
}
