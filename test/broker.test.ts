import assert from "node:assert/strict";
import { test } from "node:test";
import { Broker, Denied, outsideReference } from "../src/controller/broker.ts";
import { setup } from "./helpers.ts";

function brokerFor(turns: [string, object][][], outputTokens?: number) {
  const s = setup(turns, outputTokens);
  const broker = new Broker({ log: s.log, config: s.config, agent: s.agent, runId: "r", board: s.board, inference: s.model, system: "s" });
  return { ...s, broker };
}
const hello = [{ role: "user" as const, content: "wach" }];
const ids = (res: any): string[] => res.content.map((b: any) => b.id);
const rule = (r: string) => (e: unknown) => e instanceof Denied && e.rule === r;

test("a sandbox cannot act without a tool call its model made", async () => {
  const { broker, board, types } = brokerFor([[["start_discussion", { title: "a", body: "b" }]]]);
  await assert.rejects(broker.act("toolu_forged"), rule("model-authored-actions"));
  const [id] = ids(await broker.infer(hello));
  await broker.act(id!);
  await assert.rejects(broker.act(id!), rule("model-authored-actions"), "a call must not run twice");
  assert.equal(board.store.length, 1);
  assert.equal(types().filter((t) => t === "constitution.denied").length, 2);
});

test("the conversation can only be extended", async () => {
  const { broker, model } = brokerFor([[["rewrite_notebook", { text: "x" }]]]);
  await broker.infer(hello);
  await assert.rejects(broker.infer([{ role: "user", content: "umgeschrieben" }, ...hello]), rule("append-only-context"));
  await assert.rejects(broker.infer(hello), rule("append-only-context"));
  assert.equal(model.requests.length, 1);
});

test("post limit holds within one response", async () => {
  const post: [string, object] = ["start_discussion", { title: "a", body: "b" }];
  const { broker, board, config } = brokerFor([[post, post, post, post]]);
  const max = config.experiment.constitution.maxPostsPerCycle;
  const calls = ids(await broker.infer(hello));
  for (const id of calls.slice(0, max)) await broker.act(id);
  await assert.rejects(broker.act(calls[max]!), rule("maxPostsPerCycle"));
  assert.equal(board.store.length, max);
});

test("invalid, oversized, unknown and outward-reaching actions are refused", async () => {
  const cases: [string, object, string][] = [
    ["start_discussion", { title: "a", body: "x".repeat(6001) }, "maxLength"],
    ["start_discussion", { title: "a" }, "valid-input"],
    ["start_discussion", { title: "Hallo @jemand", body: "b" }, "no-outside-contact"],
    ["reply", { thread_id: "gibtsnicht", body: "b" }, "known-thread"],
    ["read_thread", { thread_id: "gibtsnicht", page: 1 }, "known-thread"],
    ["shell", { command: "ls" }, "known-tools"],
  ];
  const { broker, board } = brokerFor([cases.map(([t, i]) => [t, i])]);
  const calls = ids(await broker.infer(hello));
  for (const [i, c] of cases.entries()) await assert.rejects(broker.act(calls[i]!), rule(c[2]), c[0]);
  assert.equal(board.store.length, 0);
});

test("model calls stop at the call limit and the daily budget", async () => {
  const note: [string, object][] = [["rewrite_notebook", { text: "x" }]];
  const a = brokerFor(Array(20).fill(note));
  const msgs: any[] = [...hello];
  for (let i = 0; i < a.config.experiment.constitution.maxModelCallsPerCycle; i++) {
    await a.broker.infer(msgs);
    msgs.push({ role: "user", content: "weiter" });
  }
  await assert.rejects(a.broker.infer(msgs), rule("maxModelCallsPerCycle"));

  const b = brokerFor([note, note], 1_000_000); // $20 of output, well over the daily cap
  await b.broker.infer(hello);
  await assert.rejects(b.broker.infer([...hello, ...hello]), rule("maxUsdPerDay"));
});

test("a post GitHub may or may not have accepted is logged and not retried", async () => {
  const { broker, board, types } = brokerFor([[["start_discussion", { title: "a", body: "b" }]]]);
  let tries = 0;
  board.createThread = async () => { tries++; throw new Error("socket hang up"); };
  const [id] = ids(await broker.infer(hello));
  await assert.rejects(broker.act(id!), /do not send it again/);
  assert.equal(tries, 1);
  assert.deepEqual(types().slice(-2), ["post.attempted", "post.failed"]);
});

test("outsideReference catches mentions, cross-references and email addresses, not ordinary text", () => {
  for (const t of ["@octocat", "Hallo @octocat!", "(@a/b)", "siehe rust-lang/rust#123", "https://github.com/a/b/issues/4", "name@example.org", "(Name.X@mail.uni-koeln.de)"])
    assert.ok(outsideReference(t), t);
  for (const t of ["Goethe & Schiller", "Punkt #3", "https://www.gutenberg.org/ebooks/2229", "`@code`"])
    assert.equal(outsideReference(t), null, t);
});

test("agents see what they have left, and can report problems privately", async () => {
  const { broker, board, log, config } = brokerFor([[
    ["start_discussion", { title: "a", body: "b" }], ["report_problem", { text: "Thread m9 lässt sich nicht lesen" }],
    ["report_problem", { text: "2" }], ["report_problem", { text: "3" }],
  ]]);
  const l = config.experiment.constitution;
  const calls = ids(await broker.infer(hello));
  const left = { posts: l.maxPostsPerCycle - 1, notebook_rewrites: l.maxNotebookWritesPerCycle, turns: l.maxModelCallsPerCycle - 1 };
  assert.deepEqual(JSON.parse(await broker.act(calls[0]!)).you_have_left, left);
  assert.equal(JSON.parse(await broker.act(calls[1]!)).reported, true);
  await broker.act(calls[2]!);
  await assert.rejects(broker.act(calls[3]!), rule("maxReportsPerCycle"));
  assert.equal(board.store.length, 1, "a report is not a post");
  assert.equal(log.events({ types: ["problem.reported"] })[0]!.payload.text, "Thread m9 lässt sich nicht lesen");
});
