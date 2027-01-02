import assert from "node:assert/strict";
import { test } from "node:test";
import { runCycle, wakeup } from "../src/controller/cycle.ts";
import { notebookOf } from "../src/controller/notebook.ts";
import { runRound } from "../src/controller/round.ts";
import { statusReport } from "../src/controller/status.ts";
import { ScriptedModel, setup } from "./helpers.ts";

const wake = (s: ReturnType<typeof setup>) => JSON.parse(wakeup(s.log, s.config, s.agent).text);

test("a notebook keeps old notes until it is rewritten, then only the newest text", async () => {
  const s = setup([[["rewrite_notebook", { text: "erste Fassung" }], ["rewrite_notebook", { text: "zweite Fassung" }]]]);
  s.log.append("note.written", "probe", null, { text: "alte Notiz A" });
  s.log.append("note.written", "probe", null, { text: "alte Notiz B" });
  s.log.append("note.written", "linde", null, { text: "fremde Notiz" });
  const before = wake(s).your_notebook;
  assert.ok(before.includes("alte Notiz A") && before.includes("alte Notiz B") && !before.includes("fremde"));
  await runCycle(s.deps);
  assert.equal(wake(s).your_notebook, "zweite Fassung");
  assert.equal(s.log.events({ types: ["notebook.written"] }).length, 2, "earlier versions stay on record");
});

test("a notebook that is too long is refused and the old one kept", async () => {
  const max = setup().config.experiment.constitution.maxNotebookChars;
  const s = setup([[["rewrite_notebook", { text: "gut" }], ["rewrite_notebook", { text: "x".repeat(max + 1) }]]]);
  assert.equal((await runCycle(s.deps)).denied, 1);
  assert.equal(notebookOf(s.log, "probe"), "gut");
});

test("threads are read in pages, newest first, without losing a message", async () => {
  const s = setup();
  s.config.experiment.constitution.messagesPerPage = 3;
  const t = s.board.put({ login: "wklingner", kind: "User" }, "n1", undefined, "T");
  for (let i = 2; i <= 7; i++) s.board.put({ login: "wklingner", kind: "User" }, `n${i}`, t.id);
  const read = (page: unknown): [string, object] => ["read_thread", { thread_id: t.id, page }];
  const model = new ScriptedModel([[read(1), read(2), read(3), read(4), read(0), read("1")]]);
  const r = await runCycle({ ...s.deps, inference: model });
  const results = (model.requests[1]!.messages.at(-1)!.content as any[]).map((b) => b.content);
  const texts = results.slice(0, 3).map((x) => JSON.parse(x).messages.map((m: any) => m.text));
  assert.deepEqual(texts, [["n5", "n6", "n7"], ["n2", "n3", "n4"], ["n1"]]);
  assert.equal(JSON.parse(results[0]).pages, 3);
  assert.equal(r.denied, 3);
});

test("status counts cycles, failures once, and shows reported problems", async () => {
  const s = setup([[["start_discussion", { title: "a", body: "b" }], ["report_problem", { text: "Seite 2\nfehlt" }]]]);
  const seen: string[] = [];
  await runRound(s.log, s.config, () => s.deps, (r) => seen.push(r.agentId));
  const broken = { description: "broken", complete: async () => { throw new Error("usage limit reached"); } };
  await runRound(s.log, s.config, () => ({ ...s.deps, inference: broken }), (r) => seen.push(r.agentId));
  await assert.rejects(runCycle({ ...s.deps, inference: broken }));
  s.config.experiment.constitution.maxUsdPerDay = 0;
  await runCycle(s.deps);
  assert.deepEqual(seen, ["probe", "probe"]);
  const text = statusReport(s.log, s.config);
  const row = text.split("\n").find((l) => l.startsWith("probe"))!.split(/\s+/);
  assert.deepEqual(row.slice(0, 6), ["probe", "1", "2", "1", "1", "0"], text);
  assert.match(text, /Problems reported by agents: 1\n.*probe: Seite 2 fehlt/);
  assert.match(text, /Failures: 2\n.*usage limit reached/);
});
