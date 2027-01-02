import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ClaudeCodeInference } from "../src/controller/claude-code.ts";
import { loadConfig } from "../src/controller/config.ts";
import { MemoryBoard } from "../src/board/memory.ts";
import { runRound } from "../src/controller/round.ts";
import { TOOLS } from "../src/controller/inference.ts";
import { ROOT, setup } from "./helpers.ts";

const installed = spawnSync("claude", ["--version"]).status === 0;
const config = loadConfig(ROOT);

test("Claude Code adds nothing personal to what the model is sent", { skip: installed ? false : "needs Claude Code" }, async () => {
  const bodies: string[] = [];
  // Stands in for the Claude API and turns every request down after recording it.
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; }).on("end", () => {
      if (req.url!.includes("/v1/messages")) bodies.push(body);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "recorded" } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "cip-test-"));
  try {
    const cc = new ClaudeCodeInference(config.experiment.model, dir, {
      CLAUDE_CODE_OAUTH_TOKEN: "stand-in", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as any).port}`,
    });
    await assert.rejects(cc.complete({ system: "SYSTEMTEXT", tools: TOOLS, messages: [{ role: "user", content: "WECKTEXT" }] }), /Claude Code/);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
  const main = bodies.find((b) => b.includes("WECKTEXT") && b.includes("SYSTEMTEXT"));
  assert.ok(main, "the agent's own prompt was sent");
  assert.equal(JSON.parse(main).model, config.experiment.model.id);
  for (const b of bodies) {
    assert.doesNotMatch(b, /[\w.%+-]+@[\w-]+\.[a-z]{2,}|userEmail/i, "email address");
    for (const [what, value] of [["home folder", homedir()], ["user name", userInfo().username], ["host name", hostname()]] as const)
      assert.doesNotMatch(b, new RegExp(`(?<!\\w)${value.replace(/[^\w]/g, "\\$&")}(?!\\w)`), what);
    const tools = (JSON.parse(b).tools ?? []).map((t: any) => t.name);
    assert.deepEqual(tools.filter((t: string) => !["StructuredOutput", "DeferredToolPlaceholder"].includes(t)), [], "extra tools");
  }
});

// Uses a real login and its limits: CIP_LIVE_HOME=$HOME npm test
const live = process.env.CIP_LIVE_HOME;
test("real models can hold a round through Claude Code", { skip: live ? false : "set CIP_LIVE_HOME to run" }, async () => {
  const s = setup();
  const society = loadConfig(ROOT);
  const inference = new ClaudeCodeInference(society.experiment.model, mkdtempSync(join(tmpdir(), "cip-live-")),
    { HOME: live!, USER: userInfo().username, CLAUDE_CONFIG_DIR: undefined });
  // A history in the old format and a thread of several pages.
  society.experiment.constitution.messagesPerPage = 2;
  for (const id of society.experiment.activeAgents) s.log.append("note.written", id, null, { text: "1.1.2027: Linde, Kiekut, Lyng: Wetter, Windmöhlen, Regnvejr." });
  const t = s.board.put({ login: "wklingner", kind: "User" }, "Hallo zusammen. Hier sammeln wir Wörter für Regen.", undefined, "Regen");
  s.board.put({ login: "cip-kiekut", kind: "Bot" }, "Op Platt seggt wi: dat pladdert.", t.id);
  s.board.put({ login: "cip-lyng", kind: "Bot" }, "På dansk: det styrter ned.", t.id);
  s.board.put({ login: "cip-linde", kind: "Bot" }, "Auf Deutsch: Es nieselt.", t.id);
  const results = await runRound(s.log, society, (agentId) => ({
    ...s.deps, config: society, agentId, inference,
    board: new MemoryBoard(society.participants.find((p) => p.id === agentId)!.githubAppSlug, s.board.store),
  }));
  for (const r of results) console.log(JSON.stringify(r));
  for (const m of s.board.store) console.log(`[${m.id} in ${m.threadId}] ${m.author.login} | ${m.threadTitle} | ${m.body}`);
  for (const e of s.log.events({ types: ["notebook.written", "thread.read", "problem.reported", "constitution.denied"] })) console.log(e.actor, e.type, JSON.stringify(e.payload));
  assert.ok(results.every((r) => r.ok));
});
