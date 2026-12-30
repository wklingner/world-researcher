/**
 * A participant's runtime, the only code inside its container.
 *
 * It has no network, credentials or writable disk. It exchanges JSON lines with
 * the controller's broker over stdin/stdout and can ask for just two things:
 * a model call on its own conversation, and execution of a tool call its model made.
 */
import { createInterface } from "node:readline";

type Block = { type: string; id?: string };
type Reply = { ok: true; result: any } | { ok: false; error: string };

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const receive = async (): Promise<any> => {
  const { value, done } = await lines.next();
  if (done) process.exit(1);
  return JSON.parse(value);
};
const send = (m: object) => process.stdout.write(JSON.stringify(m) + "\n");
const call = async (m: object): Promise<Reply> => { send(m); return receive(); };

const start = await receive();
const messages: unknown[] = [{ role: "user", content: start.wakeup }];
let outcome = "finished";

for (;;) {
  const res = await call({ op: "infer", messages });
  if (!res.ok) { outcome = res.error; break; }
  const { stop_reason, content } = res.result as { stop_reason: string; content: Block[] };
  if (stop_reason !== "tool_use") { outcome = stop_reason; break; }
  messages.push({ role: "assistant", content });
  const results = [];
  for (const b of content) {
    if (b.type !== "tool_use") continue;
    const r = await call({ op: "act", toolUseId: b.id });
    results.push({ type: "tool_result", tool_use_id: b.id, ...(r.ok ? { content: r.result } : { content: r.error, is_error: true }) });
  }
  messages.push({ role: "user", content: results });
}
send({ op: "done", outcome });
process.exit(0);
