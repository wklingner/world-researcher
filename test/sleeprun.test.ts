import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryBoard } from "../src/board/memory.ts";
import { spentToday } from "../src/controller/broker.ts";
import { loadConfig } from "../src/controller/config.ts";
import type { CycleDeps } from "../src/controller/cycle.ts";
import { runRound } from "../src/controller/round.ts";
import { clock, hitUsageWall, hours, runSleeprun } from "../src/controller/sleeprun.ts";
import { ROOT, ScriptedModel, setup } from "./helpers.ts";

/** A night with a hand-moved clock, in Pacific winter time (UTC-8). */
function night(at = "02:00") {
  const s = setup();
  const config = loadConfig(ROOT);
  let time = Date.parse(`2027-01-09T${at}:00-08:00`);
  let woken = 0;
  const run = (o: { minutesPerWaking?: number; outputTokens?: number; fail?: (n: number) => string | undefined } = {}) => runSleeprun({
    log: s.log, config, now: () => new Date(time), sleep: async (ms) => { time += ms; },
    depsFor: (agentId): CycleDeps => {
      time += (o.minutesPerWaking ?? 1) * 60_000;
      const error = o.fail?.(++woken);
      const model = new ScriptedModel([], o.outputTokens);
      if (error) model.complete = async () => { throw new Error(error); };
      const slug = config.participants.find((p) => p.id === agentId)!.githubAppSlug;
      return { ...s.deps, config, agentId, board: new MemoryBoard(slug, s.board.store), inference: model };
    },
  });
  return { ...s, config, run, woken: () => woken, at: () => clock(new Date(time), "America/Los_Angeles") };
}

test("the hours leave a full usage window before waking", () => {
  const { config } = night();
  assert.deepEqual(hours(config), { start: 120, lastWaking: 220, stop: 240 });
  assert.equal(config.experiment.sleeprun.wake, "09:00");
  config.experiment.sleeprun.start = "04:30";
  assert.throws(() => hours(config), /must be before 03:40/);
});

test("the clock follows the researcher's timezone, summer time included", () => {
  assert.equal(clock(new Date("2027-01-09T10:00:00Z"), "America/Los_Angeles"), 120);
  assert.equal(clock(new Date("2027-07-09T09:00:00Z"), "America/Los_Angeles"), 120);
  assert.equal(clock(new Date("2027-01-09T08:05:00Z"), "America/Los_Angeles"), 5);
});

test("it refuses to run outside its hours", async () => {
  for (const at of ["01:59", "03:40", "09:00", "23:00"]) {
    const n = night(at);
    await assert.rejects(n.run(), /works only from 02:00 to 03:40/, at);
    assert.deepEqual(n.types(), []);
  }
});

test("without a wall it keeps going and stops for the morning, also mid-round", async () => {
  const n = night();
  const r = await n.run({ minutesPerWaking: 14 });
  assert.equal(r.reason, "morning stop");
  assert.ok(r.rounds > 1);
  assert.ok(n.at() < 240, "the last waking period is over before 04:00");
  assert.equal(n.log.events({ types: ["round.cut_short"] }).length, 1);
  assert.equal(n.log.verify().ok, true);
});

test("the usage wall ends the night at once, without trying the other agents", async () => {
  const n = night();
  const r = await n.run({ fail: (i) => i === 5 ? "Claude Code: You've hit your limit · resets 7am" : undefined });
  assert.equal(r.reason, "usage limit reached");
  assert.equal(n.woken(), 5);
  assert.equal(n.log.events({ types: ["sleeprun.ended"] })[0]!.payload.reason, "usage limit reached");
});

test("one stray failure is survived, two in a row are not", async () => {
  const one = night();
  assert.equal((await one.run({ minutesPerWaking: 10, fail: (i) => i === 2 ? "HTTP 502" : undefined })).reason, "morning stop");
  const two = night();
  assert.equal((await two.run({ fail: (i) => i >= 2 ? "HTTP 502" : undefined })).reason, "two failures in a row");
  assert.equal(two.woken(), 3);
});

test("the nightly cap is separate from the daily limit", async () => {
  const n = night();
  const r = await n.run({ outputTokens: 200_000 }); // about $4 per waking period
  assert.equal(r.reason, "nightly cap reached");
  assert.ok(r.usd >= 15 && r.usd < 20, String(r.usd));
  assert.equal(spentToday(n.log), 0, "the day's rounds keep their full limit");
  const day = await runRound(n.log, n.config, (agentId) => {
    const slug = n.config.participants.find((p) => p.id === agentId)!.githubAppSlug;
    return { ...n.deps, config: n.config, agentId, board: new MemoryBoard(slug, n.board.store), inference: new ScriptedModel([]) };
  });
  assert.ok(day.every((x) => x.ok && x.cycle.modelCalls === 1));
  assert.ok(spentToday(n.log) > 0);
});

test("only Claude's own limit messages count as the wall", () => {
  for (const e of ["Claude Code: You've hit your limit · resets 7am", "Claude Code: Claude usage limit reached", "Claude Code exited with 1: weekly limit reached"])
    assert.ok(hitUsageWall(e), e);
  for (const e of ["GitHub POST /graphql: HTTP 403 rate limit exceeded", "Claude Code: overloaded", "cycle exceeded 900s"])
    assert.ok(!hitUsageWall(e), e);
});
