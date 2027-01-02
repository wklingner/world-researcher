import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Board } from "../board/board.ts";
import { Broker, Denied, forAgent } from "./broker.ts";
import { requireRecordedConfig, type Config, type Participant } from "./config.ts";
import type { EventLog } from "./eventlog.ts";
import type { Inference } from "./inference.ts";
import type { Sandbox } from "./sandbox.ts";
import { notebookOf } from "./notebook.ts";
import { syncBoard, visibleMessages } from "./view.ts";

export interface CycleDeps {
  log: EventLog; config: Config; agentId: string; board: Board; inference: Inference; sandbox: Sandbox;
  root: string;
  /** Id of the sleeprun this waking period belongs to, if any. */
  sleeprun?: string;
}

/** What the agent sees when it wakes: its notes, thread overview, and messages new to it. */
export function wakeup(log: EventLog, config: Config, agent: Participant, now = new Date()) {
  const messages = visibleMessages(log, config, agent);
  const delivered = new Set(
    log.events({ types: ["cycle.completed"], actor: agent.id }).flatMap((e) => e.payload.delivered as string[]));
  const fresh = messages.filter((m) => !delivered.has(m.id) && m.sender.name !== agent.id);
  const threads = messages.filter((m) => m.opening).map((t) => ({
    thread_id: t.id, title: t.threadTitle, started_by: t.sender.name,
    messages: messages.filter((m) => m.threadId === t.id).length,
  }));
  const l = config.experiment.constitution;
  const text = JSON.stringify({
    now: now.toISOString(),
    you_were_last_awake: log.events({ types: ["cycle.completed"], actor: agent.id }).at(-1)?.ts ?? "never",
    this_time_you_have: {
      posts: l.maxPostsPerCycle, notebook_rewrites: l.maxNotebookWritesPerCycle, turns: l.maxModelCallsPerCycle, minutes: Math.floor(l.maxCycleSeconds / 60),
      characters_per_post: l.maxBodyChars, characters_in_notebook: l.maxNotebookChars, messages_per_page: l.messagesPerPage,
    },
    your_name: agent.id, your_notebook: notebookOf(log, agent.id), threads,
    new_messages: fresh.map((m) => ({ thread_id: m.threadId, thread_title: m.threadTitle, ...forAgent(m) })),
  }, null, 1);
  return { text, delivered: fresh.map((m) => m.id) };
}

function codeVersion(root: string) {
  const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try { return { commit: git("rev-parse", "HEAD"), uncommittedChanges: git("status", "--porcelain") !== "" }; }
  catch { return { commit: null, uncommittedChanges: true }; }
}

/** Wakes one agent once. */
export async function runCycle(d: CycleDeps) {
  const { log, config, board, sandbox } = d;
  const agent = config.participants.find((p) => p.id === d.agentId);
  if (!agent) throw new Error(`unknown agent "${d.agentId}"`);
  if (!config.experiment.activeAgents.includes(agent.id)) throw new Error(`"${agent.id}" is not active (see activeAgents in experiment.json)`);
  requireRecordedConfig(log, config);

  const status = await board.connect();
  if (status.live && !sandbox.isolated) throw new Error("refusing to run on the live board without a container");
  if (status.live && !status.private && !config.experiment.board.allowPublicBoard)
    throw new Error("the repository is public; make it private, or set board.allowPublicBoard and record why");

  const runId = randomUUID();
  log.append("cycle.started", agent.id, runId, {
    configHash: config.hash, code: codeVersion(d.root), node: process.version, sandbox: sandbox.description,
    model: config.experiment.model.id, modelAccess: d.inference.description, board: status,
    ...(d.sleeprun ? { sleeprun: d.sleeprun } : {}),
  });
  try {
    const snapshot = await board.readAll();
    for (const w of snapshot.warnings) log.append("board.warning", "board", runId, { warning: w });
    syncBoard(log, config, runId, snapshot.messages);
    const wake = wakeup(log, config, agent);
    const broker = new Broker({ log, config, agent, runId, board, inference: d.inference, system: config.systemPrompt(agent.id), sleeprun: d.sleeprun });
    const outcome = await converse(sandbox, broker, wake.text, config.experiment.constitution.maxCycleSeconds);
    // Nothing counts as delivered if the model never ran, e.g. when the budget was already spent.
    const delivered = broker.stats.modelCalls > 0 ? wake.delivered : [];
    const summary = { outcome, silent: broker.stats.posts === 0, delivered, ...broker.stats };
    log.append("cycle.completed", agent.id, runId, summary);
    return { runId, ...summary };
  } catch (e) {
    log.append("cycle.failed", agent.id, runId, { error: String(e) });
    throw e;
  }
}

const MAX_LINE = 20_000_000;

/** Runs the sandbox and answers its requests one at a time until it is done. */
async function converse(sandbox: Sandbox, broker: Broker, wakeText: string, seconds: number): Promise<string> {
  const { child, kill } = sandbox.start();
  let stderr = "";
  let timer: NodeJS.Timeout | undefined;
  child.stderr!.on("data", (b) => { stderr = (stderr + b).slice(-2000); });
  child.stdin!.on("error", () => {}); // the exit is reported below
  const failed = new Promise<never>((_, reject) => {
    child.on("error", reject);
    // Rejects directly, so a stuck model call cannot outlive the limit.
    timer = setTimeout(() => reject(new Error(`cycle exceeded ${seconds}s`)), seconds * 1000);
  });
  const send = (m: object) => child.stdin!.write(JSON.stringify(m) + "\n");

  const serve = async () => {
    send({ wakeup: wakeText });
    for await (const line of createInterface({ input: child.stdout! })) {
      if (line.length > MAX_LINE) throw new Error("agent sent an oversized message");
      const m = JSON.parse(line);
      if (m.op === "done") return String(m.outcome).slice(0, 200);
      try {
        if (m.op === "infer") send({ ok: true, result: await broker.infer(m.messages) });
        else if (m.op === "act") send({ ok: true, result: await broker.act(String(m.toolUseId)) });
        else throw new Denied("known-operations", "unknown operation");
      } catch (e) {
        // A model or infrastructure failure ends the cycle; refusals and post failures go to the agent.
        if (m.op === "infer" && !(e instanceof Denied)) throw e;
        send({ ok: false, error: (e as Error).message });
      }
    }
    throw new Error(`agent runtime stopped early: ${stderr.trim()}`);
  };
  try { return await Promise.race([serve(), failed]); }
  finally { clearTimeout(timer); kill(); }
}
