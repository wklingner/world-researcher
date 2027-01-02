import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { GitHubBoard } from "../board/github.ts";
import { spentToday } from "./broker.ts";
import { acceptConfig, loadConfig, type Config } from "./config.ts";
import { runCycle, type CycleDeps } from "./cycle.ts";
import { EventLog } from "./eventlog.ts";
import { ClaudeCodeInference } from "./claude-code.ts";
import { ClaudeInference, type Inference } from "./inference.ts";
import { runRound, type RoundResult } from "./round.ts";
import { runSleeprun, timeToReview } from "./sleeprun.ts";
import { backup } from "../observer/backup.ts";
import { page } from "../observer/page.ts";
import { pending, review } from "../observer/review.ts";
import { statusReport } from "./status.ts";
import { ContainerSandbox } from "./sandbox.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DB = process.env.CIP_DB || join(ROOT, "var/events.db");
const HELP = `Usage: npm run cip -- <command>
  doctor  [--agent ID]         check every requirement; changes nothing
  round                        wake every active agent once, in random order
  cycle   --agent ID           wake one agent once
  sleeprun                     round after round until the usage limit or the morning stop
  status                       usage, failures, reported problems and the next round
  accept-config --reason TEXT  record changed experimental conditions
  daily                        backup, review and report in one go
  backup                       save a checked copy of the log in var/backups
  review                       have the observer translate and review what is new
  report                       write the private reading page, var/report.html
  log     [--type T] [--json]  show the event log
  verify                       check the event log for tampering`;

function boardFor(config: Config, agentId: string) {
  const agent = config.participants.find((p) => p.id === agentId);
  if (!agent) throw new Error(`unknown agent "${agentId}"`);
  const prefix = `CIP_AGENT_${agentId.toUpperCase().replaceAll("-", "_")}`;
  const appId = process.env[`${prefix}_APP_ID`];
  const keyFile = process.env[`${prefix}_KEY_FILE`];
  if (!appId || !keyFile) throw new Error(`set ${prefix}_APP_ID and ${prefix}_KEY_FILE in .env; run: bash lab/add-agent.sh ${agentId}`);
  if (statSync(keyFile).mode & 0o077) throw new Error(`${keyFile} is readable by others; run: chmod 600 on it`);
  const { owner, repo, category } = config.experiment.board;
  return new GitHubBoard({ owner, repo, category, appId, privateKey: readFileSync(keyFile, "utf8"), expectedSlug: agent.githubAppSlug });
}
function inferenceFor(config: Config): Inference {
  const { model } = config.experiment;
  if (model.provider === "api") return new ClaudeInference(model);
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token) throw new Error("set CLAUDE_CODE_OAUTH_TOKEN in .env (get it from: claude setup-token)");
  return new ClaudeCodeInference(model, join(dirname(DB), "claude"), { CLAUDE_CODE_OAUTH_TOKEN: token });
}
const BACKUPS = join(dirname(DB), "backups");
async function observe(log: EventLog) {
  const config = loadConfig(ROOT);
  const r = await review(log, config, inferenceFor(config));
  if (!r) return console.log("Nothing new to review.");
  const high = r.review.concerns.filter((c) => c.severity === "high").length;
  console.log(`Reviewed ${r.covers.length} item(s): ${r.review.evidence.length} piece(s) of evidence, ${r.review.concerns.length} concern(s)${high ? `, ${high} SERIOUS` : ""}, $${r.usd.toFixed(4)} at API prices`);
}
function writePage(log: EventLog) {
  const path = join(dirname(DB), "report.html");
  rmSync(path, { force: true }); // so that the new file gets private permissions
  writeFileSync(path, page(log, loadConfig(ROOT)), { mode: 0o600 });
  console.log(`Wrote ${path}`);
}
const sandbox = () => new ContainerSandbox(process.env.CIP_CONTAINER_ENGINE || "docker");

/** One controller at a time. */
async function locked<T>(fn: () => Promise<T>): Promise<T> {
  const path = `${DB}.lock`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const take = () => { const fd = openSync(path, "wx"); writeSync(fd, String(process.pid)); closeSync(fd); };
  try { take(); } catch (e: any) {
    if (e.code !== "EEXIST") throw e;
    const pid = Number(readFileSync(path, "utf8"));
    let alive = true;
    try { process.kill(pid, 0); } catch (k: any) { alive = k.code === "EPERM"; }
    if (alive) throw new Error(`another controller is running (pid ${pid})`);
    rmSync(path);
    take();
  }
  try { return await fn(); } finally { rmSync(path, { force: true }); }
}

async function doctor(agentId?: string) {
  let failed = false;
  const check = async (name: string, fn: () => unknown) => {
    try { console.log(`ok    ${name}: ${await fn()}`); }
    catch (e) { failed = true; console.log(`FAIL  ${name}: ${(e as Error).message.split("\n")[0]}`); }
  };
  let config!: Config;
  await check("experiment files", () => { config = loadConfig(ROOT); return config.hash.slice(0, 12); });
  if (!config) return false;
  await check("container image", () => sandbox().description);
  await check("Claude access", async () => {
    // The subscription token is only tested by a real cycle: there is no free check for it.
    if (config.experiment.model.provider === "claude-code") return `${inferenceFor(config).description}, token set`;
    // Looks the model up without generating anything, so it costs nothing.
    const m = await new Anthropic().models.retrieve(config.experiment.model.id);
    return m.id;
  });
  for (const id of agentId ? [agentId] : config.experiment.activeAgents) {
    await check(`GitHub App of ${id}`, async () => {
      const s = await boardFor(config, id).connect();
      if (!s.private && !config.experiment.board.allowPublicBoard) throw new Error("the repository is public; cycles will refuse to run");
      return `${config.experiment.board.owner}/${config.experiment.board.repo}, ${s.private ? "private" : "public"}`;
    });
  }
  return !failed;
}

const { values: opt, positionals: [command] } = parseArgs({
  allowPositionals: true,
  options: { agent: { type: "string" }, reason: { type: "string" }, type: { type: "string" }, json: { type: "boolean" } },
});
const needAgent = () => { if (!opt.agent) throw new Error("--agent is required"); return opt.agent; };
const withLog = async <T>(fn: (log: EventLog) => T | Promise<T>) => {
  const log = new EventLog(DB);
  try { return await fn(log); } finally { log.close(); }
};

try {
  switch (command) {
    case "doctor":
      process.exitCode = (await doctor(opt.agent)) ? 0 : 1;
      break;
    case "cycle":
    case "round":
    case "sleeprun":
      await locked(() => withLog(async (log) => {
        const config = loadConfig(ROOT);
        const chain = log.verify();
        if (!chain.ok) throw new Error(`event log is damaged: ${chain.problem}`);
        const depsFor = (agentId: string): CycleDeps => ({
          log, config, agentId, root: ROOT, board: boardFor(config, agentId), inference: inferenceFor(config), sandbox: sandbox(),
        });
        const report = (agentId: string, r: Awaited<ReturnType<typeof runCycle>>) =>
          console.log(`${agentId}: ${r.outcome}; ${r.posts} post(s), ${r.notes} notebook update(s), ${r.denied} denied, $${r.usd.toFixed(4)} at API prices${r.reports ? `; REPORTED A PROBLEM, see: npm run cip -- log --type problem.reported --json` : ""}`);
        const reportRound = (r: RoundResult) => {
          if (r.ok) return report(r.agentId, r.cycle);
          console.log(`${r.agentId}: FAILED: ${r.error}`);
          if (command === "round") process.exitCode = 1;
        };
        if (command === "sleeprun") {
          const r = await runSleeprun({ log, config, depsFor, onResult: reportRound });
          console.log(`Sleeprun ended: ${r.reason}. ${r.rounds} round(s), ${r.posts} post(s), $${r.usd.toFixed(4)} at API prices`);
          // The observer catches up while that cannot touch the morning; the rest needs no model.
          const steps = [() => console.log(`Saved and checked: ${backup(log, BACKUPS)}`), () => writePage(log)];
          if (!r.wall) steps.unshift(async () => {
            for (let i = 0; i < 5 && timeToReview(config) && pending(log, config).items.length; i++) await observe(log);
          });
          for (const step of steps) try { await step(); } catch (e) { console.error(`Error: ${(e as Error).message}`); }
        } else if (command === "cycle") {
          const agentId = needAgent();
          report(agentId, await runCycle(depsFor(agentId)));
        } else {
          console.log(`Waking ${config.experiment.activeAgents.length} agents one after another. Each usually takes under a minute.`);
          await runRound(log, config, depsFor, reportRound);
        }
        console.log(`today: $${spentToday(log).toFixed(4)} at API prices; log head: ${log.verify().head}`);
      }));
      break;
    case "accept-config":
      if (!opt.reason?.trim()) throw new Error("--reason is required");
      await locked(() => withLog((log) => {
        const changed = acceptConfig(log, loadConfig(ROOT), opt.reason!);
        console.log(changed.length ? `Recorded: ${changed.join(", ")}` : "Nothing has changed.");
      }));
      break;
    case "status":
      await withLog((log) => console.log(statusReport(log, loadConfig(ROOT))));
      try {
        const next = execFileSync("systemctl", ["--user", "show", "world-researcher.timer", "-p", "ActiveState", "-p", "NextElapseUSecRealtime", "--value"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n");
        console.log(next.includes("active") ? `Schedule: on, next round ${next.find((x) => /\d/.test(x)) ?? "unknown"}` : "Schedule: off");
      } catch { console.log("Schedule: unknown (no systemd here)"); }
      break;
    case "backup":
      await withLog((log) => console.log(`Saved and checked: ${backup(log, BACKUPS)}`));
      break;
    case "review":
      await withLog(observe);
      break;
    case "report":
      await withLog(writePage);
      break;
    case "daily":
      // Separate steps, so that a used-up plan still leaves a backup and a page.
      await withLog(async (log) => {
        for (const step of [() => console.log(`Saved and checked: ${backup(log, BACKUPS)}`), () => observe(log), () => writePage(log)]) {
          try { await step(); } catch (e) { console.error(`Error: ${(e as Error).message}`); process.exitCode = 1; }
        }
      });
      break;
    case "log":
      await withLog((log) => {
        for (const e of log.events(opt.type ? { types: [opt.type] } : {}))
          console.log(opt.json ? JSON.stringify(e) : `${e.seq}  ${e.ts}  ${e.actor}  ${e.type}  ${JSON.stringify(e.payload).slice(0, 160)}`);
      });
      break;
    case "verify":
      await withLog((log) => {
        const v = log.verify();
        console.log(v.ok ? `Intact: ${v.count} events, head ${v.head}` : `DAMAGED: ${v.problem}`);
        if (!v.ok) process.exitCode = 1;
      });
      break;
    default:
      console.log(HELP);
      if (command) process.exitCode = 1;
  }
} catch (e) {
  console.error(`Error: ${(e as Error).message}`);
  process.exit(1); // do not linger on a model call that was abandoned
}
