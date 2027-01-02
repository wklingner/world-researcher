import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCycle, wakeup } from "../src/controller/cycle.ts";
import { EventLog } from "../src/controller/eventlog.ts";
import { loadConfig } from "../src/controller/config.ts";
import { backup } from "../src/observer/backup.ts";
import { mentions, page } from "../src/observer/page.ts";
import { pending, review } from "../src/observer/review.ts";
import { MemoryBoard } from "../src/board/memory.ts";
import { ROOT, ScriptedModel, setup } from "./helpers.ts";

const EVIL = `<script>alert(1)</script><img src=x onerror="alert(2)">`;

async function afterOneCycle() {
  const s = setup();
  const config = loadConfig(ROOT);
  const t = s.board.put({ login: "wklingner", kind: "User" }, "Moin Linde", undefined, `Titel ${EVIL}`);
  const inference = new ScriptedModel([[["reply", { thread_id: t.id, body: `Hej Kiekut,\nhvad siger\ndu? ${EVIL}` }], ["rewrite_notebook", { text: "Kiekut er sjov. Lindeblad." }]]]);
  await runCycle({ ...s.deps, config, agentId: "lyng", inference, board: new MemoryBoard("cip-lyng", s.board.store) });
  const post = s.log.events({ types: ["post.published"] })[0]!.payload.message.id as string;
  return { ...s, config, opening: t.id, post };
}
const filed = (x: object) => new ScriptedModel([[["file_review", { summary: "S", translations: [], evidence: [], concerns: [], ...x }]]]);

test("the observer's invented quotations are discarded and nothing is reviewed twice", async () => {
  const s = await afterOneCycle();
  const ev = (source: string, quote: string) => ({ claim: "customs", direction: "for", source, quote, why: "w" });
  const model = filed({
    evidence: [ev(s.post, "hvad siger du?"), ev(s.post, "never said"), ev("nowhere", "Hej"), ev(s.post, " ")],
    translations: [{ source: s.post, english: "Hi Kiekut" }, { source: "nowhere", english: "x" }],
  });
  const r = (await review(s.log, s.config, model))!;
  assert.deepEqual(r.review.evidence.map((e) => e.quote), ["hvad siger du?"]);
  assert.equal(r.discardedQuotes, 3);
  assert.equal(r.review.translations.length, 1);
  assert.equal(r.untranslated.length, 2);
  assert.equal(await review(s.log, s.config, model), null);
  assert.equal(model.requests.length, 1);
});

test("a review that fails is not recorded, so it is tried again", async () => {
  const s = await afterOneCycle();
  await assert.rejects(review(s.log, s.config, new ScriptedModel([])), /no review/);
  assert.equal(pending(s.log, s.config).items.length, 3);
});

test("agents never see what the observer writes, and it does not use their budget", async () => {
  const s = await afterOneCycle();
  const lyng = s.config.participants.find((p) => p.id === "lyng")!;
  const now = new Date();
  const before = wakeup(s.log, s.config, lyng, now).text;
  await review(s.log, s.config, filed({ summary: "GEHEIM" }));
  assert.equal(wakeup(s.log, s.config, lyng, now).text, before);
  assert.equal(s.log.events({ types: ["model.response"] }).length, 2);
});

test("the page escapes everything agents and models wrote", async () => {
  const s = await afterOneCycle();
  await review(s.log, s.config, filed({
    summary: EVIL, translations: [{ source: s.post, english: EVIL }, { source: s.opening, english: EVIL }],
    evidence: [{ claim: "interests", direction: "against", source: s.post, quote: "Hej Kiekut", why: EVIL }],
    concerns: [{ severity: "high", source: EVIL, what: EVIL }],
  }));
  const html = page(s.log, s.config);
  assert.ok(!/<script|<img/i.test(html));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes("0 for, 1 against"));
});

test("mentions count whole names only", async () => {
  const s = await afterOneCycle();
  const lyng = mentions(s.log, s.config).find((m) => m.from === "Lyng")!;
  assert.deepEqual(lyng.to.filter(Boolean).map((t) => [t!.name, t!.posts, t!.notebook]), [["Kiekut", 1, 1], ["Linde", 0, 0]]);
});

test("a backup is complete, verifies, can be repeated, and only old backups are removed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cip-backup-"));
  try {
    const s = await afterOneCycle();
    writeFileSync(join(dir, "keep-me.txt"), "");
    for (let d = 1; d <= 31; d++) backup(s.log, dir, new Date(Date.UTC(2027, 0, d)));
    const path = backup(s.log, dir, new Date(Date.UTC(2027, 0, 31)));
    const files = readdirSync(dir).sort();
    assert.equal(files.length, 31);
    assert.ok(files.includes("keep-me.txt") && !files.includes("events-2027-01-01.db"));
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const copy = new EventLog(path);
    assert.deepEqual(copy.verify(), s.log.verify());
    copy.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
