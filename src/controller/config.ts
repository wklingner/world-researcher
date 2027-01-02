import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { sha256, type EventLog } from "./eventlog.ts";

export interface Experiment {
  name: string;
  phase: number;
  /** Agents that are woken. The others keep their history but no longer take part. */
  activeAgents: string[];
  board: { owner: string; repo: string; category: string; allowPublicBoard: boolean };
  researcherLogins: string[];
  model: {
    /** "claude-code" uses a Claude subscription, "api" a Claude API key. */
    provider: "claude-code" | "api";
    id: string; effort: "low" | "medium" | "high" | "xhigh" | "max"; maxTokens: number;
    usdPerMTok: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };
  constitution: {
    maxModelCallsPerCycle: number; maxPostsPerCycle: number; maxNotebookWritesPerCycle: number; maxReportsPerCycle: number;
    maxTitleChars: number; maxBodyChars: number; maxNotebookChars: number; maxReportChars: number;
    /** How many messages read_thread returns at once, newest page first. */
    messagesPerPage: number;
    maxCycleSeconds: number; maxUsdPerDay: number;
  };
  /** Nightly run of round after round. Times are in `timezone`; see sleeprun.ts. */
  sleeprun: { timezone: string; start: string; wake: string; pauseMinutes: number; maxUsdPerNight: number };
}

export interface Participant {
  id: string;
  displayName: string;
  role: "test" | "participant";
  language: string;
  languageName: string;
  githubAppSlug: string;
}

export interface Config {
  experiment: Experiment;
  participants: Participant[];
  /** Everything that defines the experimental conditions, by relative path. */
  files: Record<string, string>;
  hash: string;
  systemPrompt(agentId: string): string;
}

/** Files outside experiment/ that also shape the conditions. */
const EXTRA = ["lab/world-researcher.timer", "lab/world-researcher-sleeprun.timer"];

export function loadConfig(root: string): Config {
  const dir = join(root, "experiment");
  const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith("."))
    .map((e) => relative(root, join(e.parentPath, e.name)));
  const files: Record<string, string> = {};
  for (const p of [...paths, ...EXTRA].sort()) files[p] = readFileSync(join(root, p), "utf8");

  const need = (p: string) => {
    const text = files[p];
    if (text === undefined) throw new Error(`missing ${p}`);
    return text;
  };
  const experiment = JSON.parse(need("experiment/experiment.json")) as Experiment;
  for (const [k, v] of Object.entries(experiment.constitution))
    if (!(typeof v === "number" && v > 0)) throw new Error(`constitution.${k} must be a positive number`);

  if (!["claude-code", "api"].includes(experiment.model.provider)) throw new Error('model.provider must be "claude-code" or "api"');

  const participants = Object.keys(files)
    .filter((p) => /^experiment\/agents\/[^/]+\/agent\.json$/.test(p))
    .map((p) => {
      const a = JSON.parse(need(p)) as Participant;
      if (!/^[a-z][a-z0-9-]*$/.test(a.id) || p !== `experiment/agents/${a.id}/agent.json`)
        throw new Error(`${p}: id must be lowercase and match its folder`);
      return a;
    });
  const active = experiment.activeAgents;
  if (!Array.isArray(active) || !active.length || new Set(active).size !== active.length) throw new Error("activeAgents must list each agent once");
  for (const id of active) if (!participants.some((p) => p.id === id)) throw new Error(`activeAgents names unknown agent "${id}"`);
  const slugs = participants.map((p) => p.githubAppSlug);
  if (new Set(slugs).size !== slugs.length) throw new Error("two participants share a GitHub App");

  return {
    experiment, participants, files,
    hash: sha256(JSON.stringify(files)),
    systemPrompt(agentId) {
      const p = participants.find((x) => x.id === agentId);
      if (!p) throw new Error(`unknown agent "${agentId}"`);
      const lang = p.language.split("-")[0];
      return [
        need(`experiment/agents/${agentId}/prompt.md`),
        need(`experiment/rules/constitution.${lang}.md`),
        need(`experiment/rules/social.${lang}.md`),
      ].map((s) => s.trim()).join("\n\n");
    },
  };
}

export const changedFiles = (before: Record<string, string>, after: Record<string, string>) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((p) => before[p] !== after[p]).sort();

/**
 * Conditions never change silently. The first run records them; afterwards any
 * edit blocks all cycles until the researcher records it with a reason.
 */
export function requireRecordedConfig(log: EventLog, config: Config) {
  const last = log.events({ types: ["config.recorded"] }).at(-1);
  if (!last) {
    log.append("config.recorded", "researcher", null, { reason: "initial conditions", hash: config.hash, files: config.files });
  } else if (last.payload.hash !== config.hash) {
    throw new Error(
      `experimental conditions changed: ${changedFiles(last.payload.files, config.files).join(", ")}.\n` +
      `Record the intervention first: npm run cip -- accept-config --reason "why"`);
  }
}

export function acceptConfig(log: EventLog, config: Config, reason: string) {
  const last = log.events({ types: ["config.recorded"] }).at(-1);
  if (last?.payload.hash === config.hash) return [];
  const changed = changedFiles(last?.payload.files ?? {}, config.files);
  log.append("config.recorded", "researcher", null, { reason, hash: config.hash, changed, files: config.files });
  return changed;
}
