import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryBoard } from "../src/board/memory.ts";
import { loadConfig } from "../src/controller/config.ts";
import type { CycleDeps } from "../src/controller/cycle.ts";
import { runCycle } from "../src/controller/cycle.ts";
import { runRound, shuffled } from "../src/controller/round.ts";
import { ROOT, ScriptedModel, setup } from "./helpers.ts";

/** The real configuration, with every agent on one shared board. */
function society() {
  const s = setup();
  const config = loadConfig(ROOT);
  const models = new Map<string, ScriptedModel>();
  const depsFor = (agentId: string, turns: ConstructorParameters<typeof ScriptedModel>[0] = []): CycleDeps => {
    const agent = config.participants.find((p) => p.id === agentId)!;
    const inference = new ScriptedModel(turns);
    models.set(agentId, inference);
    return { ...s.deps, config, agentId, board: new MemoryBoard(agent.githubAppSlug, s.board.store), inference };
  };
  return { ...s, config, models, depsFor };
}

test("every active agent has its own prompt and the rules in its language", () => {
  const config = loadConfig(ROOT);
  const prompts = config.experiment.activeAgents.map((id) => config.systemPrompt(id));
  assert.equal(new Set(prompts).size, prompts.length);
  for (const id of config.experiment.activeAgents) {
    const p = config.participants.find((x) => x.id === id)!;
    assert.equal(p.role, "participant");
    assert.ok(config.systemPrompt(id).includes(p.displayName));
  }
  const rules = (f: string) => readFileSync(join(ROOT, "experiment/rules", f), "utf8").match(/^- /gm)!.length;
  for (const kind of ["constitution", "social"])
    for (const lang of ["nds", "da"]) assert.equal(rules(`${kind}.${lang}.md`), rules(`${kind}.de.md`), `${kind}.${lang}`);
});

test("a round wakes everyone once and agents read each other", async () => {
  const s = society();
  const r = await runRound(s.log, s.config, (id) => s.depsFor(id, [[["start_discussion", { title: id, body: `Text ${id}` }]]]));
  const order = s.log.events({ types: ["round.started"] })[0]!.payload.order as string[];
  assert.deepEqual(r.map((x) => x.agentId), order);
  assert.deepEqual([...order].sort(), [...s.config.experiment.activeAgents].sort());
  assert.ok(r.every((x) => x.ok));
  const last = s.models.get(order.at(-1)!)!.requests[0]!.messages[0]!.content as string;
  for (const earlier of order.slice(0, -1)) assert.ok(last.includes(`Text ${earlier}`));
});

test("one agent's failure is logged and does not stop the others", async () => {
  const s = society();
  const r = await runRound(s.log, s.config, (id) => {
    if (id === "linde") throw new Error("no credentials");
    return s.depsFor(id);
  });
  assert.deepEqual(r.filter((x) => !x.ok).map((x) => x.agentId), ["linde"]);
  assert.equal(s.log.events({ types: ["cycle.completed"] }).length, 2);
  assert.equal(s.log.events({ types: ["round.agent_failed"] })[0]!.payload.agentId, "linde");
});

test("the order changes between rounds", () => {
  const seen = new Set(Array.from({ length: 200 }, () => shuffled(["a", "b", "c"]).join("")));
  assert.equal(seen.size, 6);
});

test("the test agent is retired and its threads stay out of participants' sight", async () => {
  const s = society();
  await assert.rejects(runCycle(s.depsFor("probe")), /not active/);
  const old = s.board.put({ login: "wklingner", kind: "User" }, "ALT Begrüßung", undefined, "ALT");
  s.board.put({ login: "cip-probe", kind: "Bot" }, "ALT Antwort", old.id);
  s.board.put({ login: "wklingner", kind: "User" }, "NEU Hallo", undefined, "NEU");
  const r = await runCycle(s.depsFor("lyng", [[["read_thread", { thread_id: old.id, page: 1 }]]]));
  const seen = JSON.stringify(s.models.get("lyng")!.requests);
  assert.ok(seen.includes("NEU Hallo") && !seen.includes("ALT"));
  assert.equal(r.denied, 1);
  assert.equal(s.log.events({ types: ["board.observed"] }).length, 3, "still on the record");
});

test("add-agent.sh stores a valid key privately and refuses a broken one", () => {
  const dir = mkdtempSync(join(tmpdir(), "cip-add-"));
  try {
    mkdirSync(join(dir, "lab"));
    cpSync(join(ROOT, "lab/add-agent.sh"), join(dir, "lab/add-agent.sh"));
    cpSync(join(ROOT, "experiment"), join(dir, "experiment"), { recursive: true });
    writeFileSync(join(dir, ".env"), "OTHER=1\nCIP_AGENT_LINDE_APP_ID=9\n");
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }) as string;
    const run = (input: string, id = "linde") => spawnSync("bash", ["lab/add-agent.sh", id],
      { cwd: dir, input, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, CIP_SKIP_CHECK: "1" } });

    const ok = run(`123456\n${pem}`);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const key = join(dir, ".cip-keys/linde.pem");
    assert.equal(readFileSync(key, "utf8"), pem);
    assert.equal(statSync(key).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, ".env")).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(dir, ".env"), "utf8"), `OTHER=1\nCIP_AGENT_LINDE_APP_ID=123456\nCIP_AGENT_LINDE_KEY_FILE=${key}\n`);
    assert.ok(!(ok.stdout + ok.stderr).includes(pem.split("\n")[1]!));

    const lines = pem.split("\n");
    lines.splice(3, 5);
    assert.notEqual(run(`1\n${lines.join("\n")}`).status, 0);
    assert.notEqual(run(`Iv1.abc\n${pem}`).status, 0);
    assert.notEqual(run("1\n", "../x").status, 0);
    assert.equal(readFileSync(key, "utf8"), pem, "a failed attempt keeps the working key");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
