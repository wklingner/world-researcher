import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Experiment } from "./config.ts";
import type { Inference, InferenceRequest, Message } from "./inference.ts";

const HOW_TO_ACT = (tools: InferenceRequest["tools"]) => `# How you act

You act only through your structured output: a list "actions". They are carried out in order, and you then see the results and may act again. An empty list ends this waking period. These actions exist:

${JSON.stringify(tools.map(({ name, description, input_schema }) => ({ tool: name, description, input: input_schema })), null, 1)}

The environment details and tool-use advice that surround this text come from the software that runs you and have no bearing here.`;

/**
 * Model access through a Claude subscription, using Claude Code without its tools.
 *
 * Claude Code puts the signed-in account's email address into the model's context.
 * It therefore runs with a bare token from `claude setup-token` and its own empty
 * settings folder, where it has no account details to add. test/claude-code.test.ts
 * checks what is really sent.
 */
export class ClaudeCodeInference implements Inference {
  readonly description: string;
  private readonly model: Experiment["model"];
  private readonly env: NodeJS.ProcessEnv;

  constructor(model: Experiment["model"], configDir: string, env: NodeJS.ProcessEnv) {
    this.model = model;
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    this.env = {
      PATH: process.env.PATH ?? "", LANG: "C.UTF-8", HOME: configDir, CLAUDE_CONFIG_DIR: configDir,
      DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...env,
    };
    this.description = `Claude Code ${execFileSync("claude", ["--version"], { encoding: "utf8", env: this.env }).trim()}`;
  }

  async complete({ system, tools, messages }: InferenceRequest): Promise<Message> {
    const schema = {
      type: "object", additionalProperties: false, required: ["actions"],
      properties: { actions: { type: "array", items: { anyOf: tools.map((t) => ({
        type: "object", additionalProperties: false, required: ["tool", "input"],
        properties: { tool: { type: "string", const: t.name }, input: t.input_schema },
      })) } } },
    };
    // Each call is a new session, so the whole conversation so far is passed in.
    const prompt = messages.length === 1 && typeof messages[0]!.content === "string"
      ? messages[0]!.content
      : JSON.stringify({ this_waking_period_so_far: messages }, null, 1);
    const r = await this.run(prompt, [
      "-p", "--model", this.model.id, "--effort", this.model.effort,
      "--tools", "", "--safe-mode", "--restricted", "--strict-mcp-config", "--disable-slash-commands",
      "--no-session-persistence", "--output-format", "json",
      "--system-prompt", `${system}\n\n${HOW_TO_ACT(tools)}`, "--json-schema", JSON.stringify(schema),
    ]);
    if (r.is_error || r.subtype !== "success") throw new Error(`Claude Code: ${String(r.result ?? r.subtype).slice(0, 300)}`);
    const models = Object.keys(r.modelUsage ?? {});
    if (models.some((m) => m !== this.model.id)) throw new Error(`Claude Code used ${models.join(", ")} instead of ${this.model.id}`);
    const actions = r.structured_output?.actions;
    if (!Array.isArray(actions)) throw new Error("Claude Code returned no list of actions");
    // The same shape the API returns, so the broker treats both routes alike.
    return {
      id: `cc_${r.session_id}`, type: "message", role: "assistant", model: this.model.id,
      content: actions.map((a: any) => ({ type: "tool_use", id: `toolu_${randomUUID()}`, name: a.tool, input: a.input })),
      stop_reason: actions.length ? "tool_use" : "end_turn", stop_sequence: null, usage: r.usage,
    } as unknown as Message;
  }

  private run(prompt: string, args: string[]): Promise<any> {
    // Claude Code tells the model its working folder, so use one that reveals nothing.
    const cwd = mkdtempSync(join(tmpdir(), "agent-"));
    return new Promise<any>((resolve, reject) => {
      const child = spawn("claude", args, { cwd, env: this.env, stdio: ["pipe", "pipe", "pipe"], timeout: 600_000 });
      let out = "", err = "";
      child.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
      child.stderr.setEncoding("utf8").on("data", (d) => { err = (err + d).slice(-500); });
      child.stdin.on("error", () => {});
      child.on("error", reject);
      child.on("close", (code) => {
        try { resolve(JSON.parse(out)); }
        catch { reject(new Error(`Claude Code exited with ${code}: ${err.trim() || "no result"}`)); }
      });
      child.stdin.end(prompt);
    }).finally(() => rmSync(cwd, { recursive: true, force: true }));
  }
}
