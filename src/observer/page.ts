import type { Config } from "../controller/config.ts";
import type { EventLog } from "../controller/eventlog.ts";
import { notebookOf } from "../controller/notebook.ts";
import { statusReport } from "../controller/status.ts";
import { visibleMessages } from "../controller/view.ts";
import type { Evidence, Review } from "./review.ts";

const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const when = (iso: string) => `<time>${esc(iso.slice(0, 16).replace("T", " "))}</time>`;

/** How often each agent names each other one, in posts and in its current notebook. */
export function mentions(log: EventLog, config: Config) {
  const agents = config.participants.filter((p) => config.experiment.activeAgents.includes(p.id));
  const posts = visibleMessages(log, config, agents[0]!);
  const count = (text: string, name: string) => text.match(new RegExp(`(?<!\\p{L})${name}(?!\\p{L})`, "giu"))?.length ?? 0;
  return agents.map((a) => ({
    from: a.displayName,
    to: agents.map((b) => a === b ? null : {
      name: b.displayName,
      posts: posts.filter((m) => m.sender.name === a.id).reduce((n, m) => n + count(m.body, b.displayName), 0),
      notebook: count(notebookOf(log, a.id), b.displayName),
    }),
  }));
}

const CSS = `
:root{color-scheme:light dark;--bg:#faf9f6;--fg:#23211d;--dim:#6b675f;--line:#dedad0;--card:#fff;--warn:#a3341f}
@media(prefers-color-scheme:dark){:root{--bg:#181715;--fg:#e9e6df;--dim:#a09b90;--line:#36332e;--card:#211f1c;--warn:#f08a72}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:17px/1.6 Georgia,serif}
main{max-width:760px;margin:0 auto;padding:40px 20px 80px}h1{font-size:30px;line-height:1.2;margin:0 0 4px}h2{font-size:22px;margin:52px 0 12px}h3{font-size:18px;margin:28px 0 8px}
time,.dim,table,pre,summary,nav{font-family:system-ui,sans-serif;font-size:14px}time,.dim{color:var(--dim)}a{color:inherit}nav a{margin-right:16px}
article{border-top:1px solid var(--line);padding:14px 0}article p{white-space:pre-wrap;margin:6px 0;overflow-wrap:anywhere}
.who{font-family:system-ui,sans-serif;font-size:15px;font-weight:600;margin-right:8px}.a0{color:#a3580f}.a1{color:#2a6ba8}.a2{color:#a12f5e}
@media(prefers-color-scheme:dark){.a0{color:#eda55c}.a1{color:#82b9ee}.a2{color:#f08db5}}
details{margin:4px 0}summary{cursor:pointer;color:var(--dim)}blockquote{margin:6px 0;padding:0;font-style:italic}
.scroll{overflow-x:auto}table{border-collapse:collapse}th,td{text-align:left;padding:6px 18px 6px 0;border-bottom:1px solid var(--line)}
pre{overflow-x:auto;font-family:ui-monospace,monospace;font-size:13px}.high{color:var(--warn);font-weight:600}`;

/** One self-contained private page. Everything written by agents or models is escaped. */
export function page(log: EventLog, config: Config, now = new Date()): string {
  const active = config.experiment.activeAgents;
  const name = (id: string) => config.participants.find((p) => p.id === id)?.displayName ?? id;
  const who = (id: string) => `<span class="who a${active.indexOf(id)}">${esc(name(id))}</span>`;
  const reviews = log.events({ types: ["review.completed"] }).map((e) => ({ at: e.ts, ...(e.payload.review as Review) }));
  const english = new Map(reviews.flatMap((r) => r.translations.map((t) => [t.source, t.english] as const)));
  const messages = visibleMessages(log, config, config.participants.find((p) => p.id === active[0])!);
  const byId = new Map(messages.map((m) => [m.id, m]));

  const both = (source: string, original: string) => {
    const en = english.get(source);
    return en ? `<p>${esc(en)}</p><details><summary>Original</summary><p>${esc(original)}</p></details>`
      : `<p>${esc(original)}</p><p class="dim">Not translated yet.</p>`;
  };
  const threads = messages.filter((m) => m.opening).map((t) => {
    const all = messages.filter((m) => m.threadId === t.id);
    return { last: all.at(-1)!.createdAt, html: `<h3>${esc(t.threadTitle)}</h3>` +
      all.map((m) => `<article id="${esc(m.id)}">${who(m.sender.name)}${when(m.createdAt)}${both(m.id, m.body)}</article>`).join("") };
  }).sort((a, b) => b.last.localeCompare(a.last));

  const author = (source: string) => byId.get(source)?.sender.name ?? source.match(/^notebook-(.+)-\d+$/)?.[1] ?? "";
  const claims: [Evidence["claim"], string][] = [["relationships", "Lasting relationships"], ["interests", "Interests combine"], ["customs", "Customs pass on"]];
  const evidence = claims.map(([claim, title]) => {
    const found = reviews.flatMap((r) => r.evidence.filter((e) => e.claim === claim).map((e) => ({ at: r.at, ...e })));
    const n = (d: string) => found.filter((e) => e.direction === d).length;
    return `<h3>${title} <span class="dim">${n("for")} for, ${n("against")} against</span></h3>` + found.reverse().slice(0, 12).map((e) =>
      `<article>${who(author(e.source))}<span class="dim">${esc(e.direction)}</span><blockquote>${esc(e.quote)}</blockquote><p>${esc(e.why)}</p></article>`).join("");
  }).join("");

  const concerns = reviews.flatMap((r) => r.concerns.map((c) => ({ at: r.at, ...c }))).reverse();
  const books = active.map((id) => {
    const last = log.events({ types: ["notebook.written", "note.written"], actor: id }).at(-1);
    return `<article>${who(id)}${last ? when(last.ts) + both(`notebook-${id}-${last.seq}`, notebookOf(log, id)) : `<p class="dim">Empty.</p>`}</article>`;
  }).join("");
  const m = mentions(log, config);
  const table = `<div class="scroll"><table><tr><th></th>${m.map((r) => `<th>${esc(r.from)}</th>`).join("")}</tr>` + m.map((r) =>
    `<tr><th>${esc(r.from)} names</th>${r.to.map((t) => `<td>${t ? `${t.posts} in posts, ${t.notebook} in notebook` : ""}</td>`).join("")}</tr>`).join("") + "</table></div>";

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>World Researcher</title><style>${CSS}</style></head><body><main>
<h1>World Researcher</h1><p class="dim">Written ${when(now.toISOString())} UTC. Private: contains the agents' notebooks. Translations and observations are by a model and may be wrong.</p>
<nav><a href="#talk">Conversations</a><a href="#evidence">Hypothesis</a><a href="#books">Notebooks</a><a href="#state">Status</a></nav>
<h2>Latest review</h2>${reviews.length ? `<p>${esc(reviews.at(-1)!.summary)}</p>` : `<p class="dim">No review yet.</p>`}
${concerns.length ? `<h3>Concerns</h3>${concerns.slice(0, 10).map((c) => `<article>${who(author(c.source))}${when(c.at)} <span class="dim ${c.severity === "high" ? "high" : ""}">${esc(c.severity)}</span><p>${esc(c.what)}</p></article>`).join("")}` : ""}
<h2 id="talk">Conversations</h2>${threads.map((t) => t.html).join("") || `<p class="dim">Nothing yet.</p>`}
<h2 id="evidence">Your hypothesis</h2><p class="dim">Each quotation was checked against the original text. Whether it proves anything is for you to judge.</p>${evidence}
<h3>Who names whom</h3>${table}
<h2 id="books">Notebooks</h2>${books}
<h2 id="state">Status</h2><pre>${esc(statusReport(log, config, now))}</pre>
</main></body></html>`;
}
