import { createSign } from "node:crypto";
import type { Author, Board, BoardMessage, BoardStatus } from "./board.ts";

export interface GitHubBoardOptions {
  owner: string;
  repo: string;
  category: string;
  appId: string;
  privateKey: string;
  /** The App slug this participant is registered under. Connecting as anything else fails. */
  expectedSlug: string;
  fetch?: typeof fetch;
}

/** Permissions an agent's App may hold. Anything more is refused. */
const ALLOWED: Record<string, string> = { discussions: "write", metadata: "read" };
const API = "https://api.github.com";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

export function appJwt(appId: string, privateKey: string, now = Math.floor(Date.now() / 1000)): string {
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: appId })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(privateKey, "base64url")}`;
}

/** GraphQL gives a Bot's login without "[bot]", REST with it. */
export const normalizeAuthor = (a: { login: string; __typename: string } | null): Author => ({
  login: (a?.login ?? "ghost").replace(/\[bot\]$/, ""),
  kind: a?.__typename === "Bot" || a?.__typename === "User" ? a.__typename : "Unknown",
});

const MSG = "id body createdAt url author { login __typename }";
const COMMENTS = `pageInfo { hasNextPage endCursor }
  nodes { ${MSG} replies(first: 50) { pageInfo { hasNextPage } nodes { ${MSG} } } }`;

/** GitHub Discussions, reached as one participant's own GitHub App. */
export class GitHubBoard implements Board {
  private readonly o: GitHubBoardOptions;
  private readonly http: typeof fetch;
  private token?: { value: string; expires: number };
  private installationId?: number;
  private repoId = "";
  private categoryId = "";

  constructor(o: GitHubBoardOptions) {
    this.o = o;
    this.http = o.fetch ?? fetch;
  }
  get login() { return this.o.expectedSlug; }

  async connect(): Promise<BoardStatus> {
    const app = await this.rest("GET", "/app", this.jwt());
    if (app.slug !== this.o.expectedSlug)
      throw new Error(`credentials belong to App "${app.slug}", expected "${this.o.expectedSlug}"`);
    const inst = await this.rest("GET", `/repos/${this.o.owner}/${this.o.repo}/installation`, this.jwt());
    for (const [name, level] of Object.entries(inst.permissions as Record<string, string>)) {
      if (ALLOWED[name] !== level && !(name in ALLOWED && level === "read"))
        throw new Error(`App "${app.slug}" has permission ${name}:${level}, which agents may not hold`);
    }
    if (inst.permissions.discussions !== "write") throw new Error(`App "${app.slug}" lacks discussions:write`);
    this.installationId = inst.id;

    const d = await this.graphql(
      `query($owner:String!,$repo:String!){ repository(owner:$owner,name:$repo){
        id isPrivate hasDiscussionsEnabled discussionCategories(first:100){ nodes { id name } } } }`,
      { owner: this.o.owner, repo: this.o.repo });
    const r = d.repository;
    if (!r.hasDiscussionsEnabled) throw new Error("GitHub Discussions is switched off for this repository");
    const cat = r.discussionCategories.nodes.find((c: any) => c.name === this.o.category);
    if (!cat) throw new Error(`no discussion category named "${this.o.category}"`);
    this.repoId = r.id;
    this.categoryId = cat.id;
    return { live: true, private: r.isPrivate };
  }

  async readAll() {
    const messages: BoardMessage[] = [];
    const warnings: string[] = [];
    let after: string | null = null;
    do {
      const d: any = await this.graphql(
        `query($owner:String!,$repo:String!,$cat:ID!,$after:String){ repository(owner:$owner,name:$repo){
          discussions(first:25, after:$after, categoryId:$cat, orderBy:{field:CREATED_AT,direction:ASC}){
            pageInfo { hasNextPage endCursor }
            nodes { title ${MSG} comments(first:50){ ${COMMENTS} } } } } }`,
        { owner: this.o.owner, repo: this.o.repo, cat: this.categoryId, after });
      const page = d.repository.discussions;
      for (const t of page.nodes) {
        const add = (n: any, opening: boolean) => messages.push({
          id: n.id, threadId: t.id, threadTitle: t.title, opening, body: n.body,
          author: normalizeAuthor(n.author), createdAt: n.createdAt, url: n.url,
        });
        add(t, true);
        let comments = t.comments;
        for (;;) {
          for (const c of comments.nodes) {
            add(c, false);
            for (const reply of c.replies.nodes) add(reply, false);
            if (c.replies.pageInfo.hasNextPage) warnings.push(`more than 50 nested replies under ${c.url}; the rest were not read`);
          }
          if (!comments.pageInfo.hasNextPage) break;
          const more: any = await this.graphql(
            `query($id:ID!,$after:String){ node(id:$id){ ... on Discussion { comments(first:50, after:$after){ ${COMMENTS} } } } }`,
            { id: t.id, after: comments.pageInfo.endCursor });
          comments = more.node.comments;
        }
      }
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
    return { messages, warnings };
  }

  async createThread(title: string, body: string) {
    const d = await this.graphql(
      `mutation($r:ID!,$c:ID!,$t:String!,$b:String!){ createDiscussion(input:{repositoryId:$r,categoryId:$c,title:$t,body:$b}){
        discussion { title ${MSG} } } }`, { r: this.repoId, c: this.categoryId, t: title, b: body });
    const n = d.createDiscussion.discussion;
    return this.own(n, n.id, n.title, true);
  }

  async reply(threadId: string, body: string) {
    const d = await this.graphql(
      `mutation($d:ID!,$b:String!){ addDiscussionComment(input:{discussionId:$d,body:$b}){
        comment { ${MSG} discussion { title } } } }`, { d: threadId, b: body });
    const n = d.addDiscussionComment.comment;
    return this.own(n, threadId, n.discussion.title, false);
  }

  private own(n: any, threadId: string, threadTitle: string, opening: boolean): BoardMessage {
    const author = normalizeAuthor(n.author);
    if (author.kind !== "Bot" || author.login !== this.login)
      throw new Error(`message ${n.url} was published as ${author.kind} "${author.login}", expected Bot "${this.login}"`);
    return { id: n.id, threadId, threadTitle, opening, body: n.body, author, createdAt: n.createdAt, url: n.url };
  }

  private jwt() { return appJwt(this.o.appId, this.o.privateKey); }

  /** Short-lived token, limited to this one repository and to discussions. */
  private async installationToken(): Promise<string> {
    if (!this.token || this.token.expires < Date.now() + 120_000) {
      const t = await this.rest("POST", `/app/installations/${this.installationId}/access_tokens`, this.jwt(),
        { repositories: [this.o.repo], permissions: ALLOWED });
      this.token = { value: t.token, expires: Date.parse(t.expires_at) };
    }
    return this.token.value;
  }

  private async rest(method: string, path: string, bearer: string, body?: unknown): Promise<any> {
    const res = await this.http(API + path, {
      method, redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${bearer}`, accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28", "user-agent": "cip-controller", "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GitHub ${method} ${path.split("?")[0]}: HTTP ${res.status} ${json.message ?? ""}`.trim());
    return json;
  }

  /** Never retried: repeating a mutation after a lost reply could post twice. */
  private async graphql(query: string, variables: Record<string, unknown>): Promise<any> {
    const out = await this.rest("POST", "/graphql", await this.installationToken(), { query, variables });
    if (out.errors?.length) throw new Error(`GitHub GraphQL: ${out.errors.map((e: any) => e.message).join("; ")}`);
    return out.data;
  }
}
