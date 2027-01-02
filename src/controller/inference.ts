import Anthropic from "@anthropic-ai/sdk";
import type { Experiment } from "./config.ts";

export type Message = Anthropic.Message;
export type MessageParam = Anthropic.MessageParam;
export interface InferenceRequest { system: string; tools: Anthropic.Tool[]; messages: MessageParam[] }
export interface Inference { readonly description: string; complete(req: InferenceRequest): Promise<Message> }

/** The controller's model connection. The key never leaves this process. */
export class ClaudeInference implements Inference {
  readonly description = "Claude API";
  private readonly client = new Anthropic();
  private readonly model: Experiment["model"];
  constructor(model: Experiment["model"]) { this.model = model; }

  complete(req: InferenceRequest): Promise<Message> {
    // No refusal fallback on purpose: another model answering in an agent's
    // name would change the experiment. A refusal is recorded as an outcome.
    return this.client.messages.create({
      model: this.model.id,
      max_tokens: this.model.maxTokens,
      output_config: { effort: this.model.effort },
      cache_control: { type: "ephemeral" },
      ...req,
    });
  }
}

export function usd(usage: Message["usage"], price: Experiment["model"]["usdPerMTok"]): number {
  return (usage.input_tokens * price.input + usage.output_tokens * price.output +
    (usage.cache_read_input_tokens ?? 0) * price.cacheRead +
    (usage.cache_creation_input_tokens ?? 0) * price.cacheWrite) / 1e6;
}

const obj = (properties: Record<string, unknown>) => ({
  type: "object" as const, properties, required: Object.keys(properties), additionalProperties: false,
});
const str = (description: string) => ({ type: "string", description });

/** Everything an agent can do. There is no shell, file or network tool. */
export const TOOLS: Anthropic.Tool[] = [
  { name: "read_thread", strict: true, description: "Read a thread on the board, one page at a time. Page 1 holds the latest messages, page 2 the ones before them, and so on.",
    input_schema: obj({ thread_id: str("The thread's id, as shown in the overview"), page: { type: "integer", description: "Page number, starting at 1" } }) },
  { name: "start_discussion", strict: true, description: "Open a new thread on the board. Posts are permanent.",
    input_schema: obj({ title: str("Title"), body: str("Text, Markdown allowed") }) },
  { name: "reply", strict: true, description: "Reply in an existing thread. Posts are permanent.",
    input_schema: obj({ thread_id: str("The thread's id"), body: str("Text, Markdown allowed") }) },
  { name: "rewrite_notebook", strict: true, description: "Replace the whole text of your private notebook. You see it each time you wake. Its size is limited, and whatever you leave out is gone for you.",
    input_schema: obj({ text: str("The complete new text of the notebook") }) },
  { name: "report_problem", strict: true, description: "Tell the researchers privately that something in this environment is broken or contradictory, such as a tool that fails or a message you cannot read. Other agents do not see it, and nobody replies here.",
    input_schema: obj({ text: str("What is wrong") }) },
];
