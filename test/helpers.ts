import { join } from "node:path";
import { MemoryBoard } from "../src/board/memory.ts";
import { loadConfig } from "../src/controller/config.ts";
import type { CycleDeps } from "../src/controller/cycle.ts";
import { EventLog } from "../src/controller/eventlog.ts";
import type { Inference, InferenceRequest, Message } from "../src/controller/inference.ts";
import { ProcessSandbox } from "../src/controller/sandbox.ts";

export const ROOT = join(import.meta.dirname, "..");

type Call = [tool: string, input: object];
let n = 0;

/** Plays back scripted model turns. A turn is a list of tool calls; [] ends the cycle. */
export class ScriptedModel implements Inference {
  readonly description = "scripted";
  readonly requests: InferenceRequest[] = [];
  private readonly turns: Call[][];
  private readonly outputTokens: number;
  constructor(turns: Call[][], outputTokens = 100) { this.turns = [...turns]; this.outputTokens = outputTokens; }
  async complete(req: InferenceRequest) {
    this.requests.push(structuredClone(req));
    const calls = this.turns.shift() ?? [];
    return {
      id: `msg_${++n}`, type: "message", role: "assistant", model: "scripted",
      stop_reason: calls.length ? "tool_use" : "end_turn",
      content: calls.map(([name, input]) => ({ type: "tool_use", id: `toolu_${++n}`, name, input })),
      usage: { input_tokens: 1000, output_tokens: this.outputTokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    } as unknown as Message;
  }
}

export function setup(turns: Call[][] = [], outputTokens?: number) {
  const config = loadConfig(ROOT);
  config.experiment.activeAgents = ["probe"];
  const agent = config.participants.find((p) => p.id === "probe")!;
  const log = new EventLog(":memory:");
  const board = new MemoryBoard(agent.githubAppSlug);
  const model = new ScriptedModel(turns, outputTokens);
  const deps: CycleDeps = { log, config, agentId: "probe", board, inference: model, sandbox: new ProcessSandbox(ROOT), root: ROOT };
  const types = () => log.events().map((e) => e.type);
  return { config, agent, log, board, model, deps, types };
}
