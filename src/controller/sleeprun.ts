import { randomUUID } from "node:crypto";
import { spentInSleeprun } from "./broker.ts";
import { requireRecordedConfig, type Config } from "./config.ts";
import type { CycleDeps } from "./cycle.ts";
import type { EventLog } from "./eventlog.ts";
import { runRound, type RoundResult } from "./round.ts";

/** Usage windows last five hours from first use, so one opened earlier than this before waking is over by then. */
const WINDOW_MINUTES = 300;
/** Longer than any single waking period (constitution.maxCycleSeconds). */
const MARGIN_MINUTES = 20;

const minutes = (hhmm: string) => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) throw new Error(`"${hhmm}" is not a time like 02:00`);
  return Number(m[1]) * 60 + Number(m[2]);
};
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** When a sleeprun may act, in minutes after midnight in the researcher's timezone. */
export function hours(config: Config) {
  const p = config.experiment.sleeprun;
  const start = minutes(p.start);
  const stop = minutes(p.wake) - WINDOW_MINUTES;
  const lastWaking = stop - MARGIN_MINUTES;
  if (config.experiment.constitution.maxCycleSeconds >= MARGIN_MINUTES * 60) throw new Error("maxCycleSeconds is too long for a sleeprun to end on time");
  if (start >= lastWaking) throw new Error(`sleeprun.start must be before ${hhmm(Math.max(lastWaking, 0))} for waking at ${p.wake}`);
  return { start, lastWaking, stop };
}

export function clock(now: Date, timezone: string) {
  const part = (type: string) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(now).find((p) => p.type === type)!.value);
  return part("hour") * 60 + part("minute");
}

/** Claude Code's message when the plan's session or weekly limit is used up. */
export const hitUsageWall = (error: string) => /^Claude Code\b.*\blimit\b/is.test(error);

export interface SleeprunDeps {
  log: EventLog; config: Config; depsFor: (agentId: string) => CycleDeps;
  onResult?: (r: RoundResult) => void;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Round after round while the researcher sleeps, until the plan's usage limit, the
 * nightly cap, or the time after which usage would still count against the morning.
 */
export async function runSleeprun(d: SleeprunDeps) {
  const { log, config } = d;
  const now = d.now ?? (() => new Date());
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
  const plan = config.experiment.sleeprun;
  const h = hours(config);
  const late = () => { const t = clock(now(), plan.timezone); return t < h.start || t >= h.lastWaking; };
  if (late()) throw new Error(`a sleeprun works only from ${hhmm(h.start)} to ${hhmm(h.lastWaking)} (${plan.timezone}), so that it cannot block your morning`);
  requireRecordedConfig(log, config);

  const id = randomUUID();
  log.append("sleeprun.started", "system", null, { id, plan, lastWaking: hhmm(h.lastWaking), stop: hhmm(h.stop) });
  let rounds = 0, posts = 0, failuresInARow = 0, wall = false;
  const stopReason = (): string | null =>
    wall ? "usage limit reached"
    : failuresInARow >= 2 ? "two failures in a row"
    : late() ? "morning stop"
    : spentInSleeprun(log, id) >= plan.maxUsdPerNight ? "nightly cap reached"
    : null;

  let reason: string | null = null;
  try {
    while (!(reason = stopReason())) {
      rounds++;
      await runRound(log, config, d.depsFor, (r) => {
        if (r.ok) { posts += r.cycle.posts; failuresInARow = 0; }
        else { failuresInARow++; wall ||= hitUsageWall(r.error); }
        d.onResult?.(r);
      }, { sleeprun: id, stopReason });
      if (!stopReason()) await sleep(plan.pauseMinutes * 60_000);
    }
  } catch (e) { reason = `error: ${(e as Error).message}`; throw e; }
  finally { log.append("sleeprun.ended", "system", null, { id, reason, rounds, posts, usd: spentInSleeprun(log, id) }); }
  return { id, reason, rounds, posts, usd: spentInSleeprun(log, id), wall };
}

/** True while there is still time for the observer's model calls before the morning. */
export const timeToReview = (config: Config, now = new Date()) =>
  clock(now, config.experiment.sleeprun.timezone) < hours(config).stop - 10;
