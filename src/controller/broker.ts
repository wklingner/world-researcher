import type Anthropic from "@anthropic-ai/sdk";
import type { Board } from "../board/board.ts";
import type { Config, Participant } from "./config.ts";
import type { EventLog, LogEvent } from "./eventlog.ts";
import { TOOLS, usd, type Inference, type Message, type MessageParam } from "./inference.ts";
import { visibleMessages, type recordedMessages } from "./view.ts";

/** A request the constitution does not allow. The reason is returned to the agent. */
export class Denied extends Error {
  readonly rule: string;
  constructor(rule: string, message: string) { super(message); this.rule = rule; }
}

/** Text that would reach or expose people outside the experiment. */
export function outsideReference(text: string): string | null {
  if (/[\w.%+-]+@[\w-]+(\.[\w-]+)*\.[a-z]{2,}/i.test(text)) return "an email address";
  if (/(^|[^\w`])@[a-z0-9]/i.test(text)) return "an @mention";
  if (/[\w.-]+\/[\w.-]+#\d+/.test(text)) return "a reference to another repository";
  if (/github\.com\/[^\s/]+\/[^\s/]+\/(issues|pull|discussions|commit)\//i.test(text)) return "a link GitHub would turn into a cross-reference";
  return null;
}

const sum = (events: LogEvent[]) => events.reduce((total, e) => total + e.payload.usd, 0);
const sleeprunOf = (log: EventLog) => new Map<string | null, string>(
  log.events({ types: ["cycle.started"] }).filter((e) => e.payload.sleeprun).map((e) => [e.runId, e.payload.sleeprun]));

/** Spending by ordinary rounds. Sleepruns have their own cap, so a busy night cannot silence the day. */
export function spentToday(log: EventLog, now = new Date()) {
  const night = sleeprunOf(log);
  return sum(log.events({ types: ["model.response"], since: now.toISOString().slice(0, 10) }).filter((e) => !night.has(e.runId)));
}
export function spentInSleeprun(log: EventLog, id: string) {
  const night = sleeprunOf(log);
  return sum(log.events({ types: ["model.response"] }).filter((e) => night.get(e.runId) === id));
}

/**
 * The only thing a sandboxed agent can talk to. One broker serves one agent for
 * one cycle, so identity comes from the connection, never from what is said on it.
 */
export class Broker {
  readonly stats = { modelCalls: 0, posts: 0, notes: 0, reports: 0, denied: 0, usd: 0, lastStop: "" };
  private history: MessageParam[] = [];
  private pending = new Map<string, Anthropic.ToolUseBlock>();
  private readonly d: {
    log: EventLog; config: Config; agent: Participant; runId: string;
    board: Board; inference: Inference; system: string;
    /** Set during a sleeprun, which has its own spending cap. */
    sleeprun?: string;
  };
  constructor(deps: Broker["d"]) { this.d = deps; }

  private get limits() { return this.d.config.experiment.constitution; }
  /** What the agent can still do before it goes back to sleep. */
  remaining() {
    const l = this.limits, s = this.stats;
    return { posts: l.maxPostsPerCycle - s.posts, notebook_rewrites: l.maxNotebookWritesPerCycle - s.notes, turns: l.maxModelCallsPerCycle - s.modelCalls };
  }

  private record(type: string, payload: unknown) { return this.d.log.append(type, this.d.agent.id, this.d.runId, payload); }

  private async guard<T>(action: string, fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) {
      if (e instanceof Denied) {
        this.stats.denied++;
        this.record("constitution.denied", { action, rule: e.rule, reason: e.message });
      }
      throw e;
    }
  }

  /** Runs the model on a conversation that may only ever grow. */
  infer(messages: MessageParam[]): Promise<Message> {
    return this.guard("infer", async () => {
      if (!Array.isArray(messages) || messages.length <= this.history.length ||
          JSON.stringify(messages.slice(0, this.history.length)) !== JSON.stringify(this.history))
        throw new Denied("append-only-context", "the conversation may only be extended");
      if (this.stats.modelCalls >= this.limits.maxModelCallsPerCycle)
        throw new Denied("maxModelCallsPerCycle", "no model calls left in this cycle");
      // Checked before each call, so the cap can be passed by at most one call.
      if (this.d.sleeprun) {
        if (spentInSleeprun(this.d.log, this.d.sleeprun) >= this.d.config.experiment.sleeprun.maxUsdPerNight)
          throw new Denied("maxUsdPerNight", "tonight's budget is used up");
      } else if (spentToday(this.d.log) >= this.limits.maxUsdPerDay)
        throw new Denied("maxUsdPerDay", "today's budget is used up");

      this.stats.modelCalls++;
      this.record("model.request", { added: messages.slice(this.history.length) });
      const res = await this.d.inference.complete({ system: this.d.system, tools: TOOLS, messages });
      const cost = usd(res.usage, this.d.config.experiment.model.usdPerMTok);
      this.stats.usd += cost;
      this.stats.lastStop = String(res.stop_reason);
      this.record("model.response", { response: res, usd: cost });
      this.history = structuredClone(messages);
      this.pending = new Map(res.stop_reason === "tool_use"
        ? res.content.filter((b) => b.type === "tool_use").map((b) => [b.id, b]) : []);
      return res;
    });
  }

  /**
   * Performs a tool call the model made in its latest response. The sandbox names
   * only the call's id; the content is taken from the controller's own copy, so
   * nothing can be posted that the agent's model did not write.
   */
  act(toolUseId: string): Promise<string> {
    return this.guard("act", async () => {
      const call = this.pending.get(toolUseId);
      if (!call) throw new Denied("model-authored-actions", "no such pending tool call");
      this.pending.delete(toolUseId);
      const input = (call.input ?? {}) as Record<string, unknown>;
      const text = (key: string, max?: number) => {
        const v = input[key];
        if (typeof v !== "string" || !v.trim()) throw new Denied("valid-input", `"${key}" must be non-empty text`);
        if (max && v.length > max) throw new Denied("maxLength", `"${key}" has ${v.length} characters, the limit is ${max}`);
        return v;
      };
      const publishable = (s: string) => {
        const found = outsideReference(s);
        if (found) throw new Denied("no-outside-contact", `the text contains ${found}, which would reach or expose people outside the experiment`);
        return s;
      };
      const thread = () => {
        const id = text("thread_id");
        const msgs = visibleMessages(this.d.log, this.d.config, this.d.agent).filter((m) => m.threadId === id);
        if (!msgs.length) throw new Denied("known-thread", "there is no thread with that id");
        return { id, msgs };
      };

      switch (call.name) {
        case "read_thread": {
          const { id, msgs } = thread();
          const size = this.limits.messagesPerPage;
          const pages = Math.ceil(msgs.length / size);
          const page = input.page as number;
          if (!Number.isInteger(page) || page < 1 || page > pages) throw new Denied("valid-input", `"page" must be a whole number from 1 to ${pages}`);
          const end = msgs.length - (page - 1) * size;
          const shown = msgs.slice(Math.max(0, end - size), end);
          this.record("thread.read", { threadId: id, page, pages, messages: shown.length });
          return this.answer({ title: msgs[0]!.threadTitle, page, pages, messages: shown.map(forAgent) });
        }
        case "rewrite_notebook": {
          const note = text("text", this.limits.maxNotebookChars);
          if (this.stats.notes >= this.limits.maxNotebookWritesPerCycle) throw new Denied("maxNotebookWritesPerCycle", "the notebook cannot be rewritten again in this cycle");
          this.stats.notes++;
          this.record("notebook.written", { text: note });
          return this.answer({ saved: true });
        }
        case "report_problem": {
          const report = text("text", this.limits.maxReportChars);
          if (this.stats.reports >= this.limits.maxReportsPerCycle) throw new Denied("maxReportsPerCycle", "no reports left in this cycle");
          this.stats.reports++;
          this.record("problem.reported", { text: report });
          return this.answer({ reported: true });
        }
        case "start_discussion": {
          const title = publishable(text("title", this.limits.maxTitleChars));
          const body = publishable(text("body", this.limits.maxBodyChars));
          return this.publish(call.id, { title, body }, () => this.d.board.createThread(title, body));
        }
        case "reply": {
          const { id } = thread();
          const body = publishable(text("body", this.limits.maxBodyChars));
          return this.publish(call.id, { threadId: id, body }, () => this.d.board.reply(id, body));
        }
        default:
          throw new Denied("known-tools", `there is no tool called ${call.name}`);
      }
    });
  }

  private answer(result: object) { return JSON.stringify({ ...result, you_have_left: this.remaining() }); }

  private async publish(toolUseId: string, content: object, send: () => ReturnType<Board["reply"]>) {
    if (this.stats.posts >= this.limits.maxPostsPerCycle) throw new Denied("maxPostsPerCycle", "no posts left in this cycle");
    this.stats.posts++;
    // Intent first: if the process dies mid-request, the log shows an unresolved attempt.
    this.record("post.attempted", { toolUseId, ...content });
    try {
      const message = await send();
      this.record("post.published", { toolUseId, message, sender: { kind: "agent", name: this.d.agent.id } });
      return this.answer({ published: true, thread_id: message.threadId });
    } catch (e) {
      this.record("post.failed", { toolUseId, error: String(e) });
      throw new Error("the board could not confirm this post; do not send it again in this cycle");
    }
  }
}

export const forAgent = (m: ReturnType<typeof recordedMessages>[number]) =>
  ({ from: m.sender.name, role: m.sender.kind, at: m.createdAt, text: m.body });
