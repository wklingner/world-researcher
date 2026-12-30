import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { GitHubBoard } from "../src/board/github.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" },
});
const bot = { login: "cip-probe", __typename: "Bot" };
const msg = (id: string, author: object = bot) => ({ id, body: id, createdAt: "t", url: `u/${id}`, author, title: "T" });
const end = { hasNextPage: false, endCursor: null };

/** Stands in for api.github.com and records what was sent. */
function fake(over: { slug?: string; permissions?: object; author?: object; discussions?: boolean } = {}) {
  const sent: { url: string; auth: string; body: any }[] = [];
  const http = (async (url: string, init: any) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    sent.push({ url, auth: init.headers.authorization, body });
    const reply = () => {
      if (url.endsWith("/app")) return { slug: over.slug ?? "cip-probe" };
      if (url.endsWith("/installation")) return { id: 7, permissions: over.permissions ?? { discussions: "write", metadata: "read" } };
      if (url.endsWith("/access_tokens")) return { token: "short-lived", expires_at: new Date(Date.now() + 3600e3).toISOString() };
      const q: string = body.query;
      if (q.includes("discussionCategories")) return { data: { repository: { id: "R", isPrivate: true, hasDiscussionsEnabled: over.discussions ?? true, discussionCategories: { nodes: [{ id: "C", name: "General" }] } } } };
      if (q.includes("addDiscussionComment")) return { data: { addDiscussionComment: { comment: { ...msg("c9", over.author), discussion: { title: "T" } } } } };
      if (q.includes("node(id")) return { data: { node: { comments: { pageInfo: end, nodes: [{ ...msg("c2"), replies: { pageInfo: end, nodes: [msg("r1")] } }] } } } };
      const first = !body.variables.after;
      return { data: { repository: { discussions: {
        pageInfo: first ? { hasNextPage: true, endCursor: "p2" } : end,
        nodes: [first
          ? { ...msg("d1"), comments: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [{ ...msg("c1"), replies: { pageInfo: end, nodes: [] } }] } }
          : { ...msg("d2", { login: "x", __typename: "User" }), comments: { pageInfo: end, nodes: [] } }],
      } } } };
    };
    return new Response(JSON.stringify(reply()), { status: 200 });
  }) as unknown as typeof fetch;
  const board = new GitHubBoard({ owner: "o", repo: "r", category: "General", appId: "42", privateKey, expectedSlug: "cip-probe", fetch: http });
  return { board, sent };
}

test("signs in as the App and asks for a token limited to this repository", async () => {
  const { board, sent } = fake();
  assert.deepEqual(await board.connect(), { live: true, private: true });
  const [h, p, sig] = sent[0]!.auth.replace("Bearer ", "").split(".");
  assert.ok(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, sig!, "base64url"));
  const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
  assert.equal(claims.iss, "42");
  assert.ok(claims.exp - claims.iat <= 600, "GitHub rejects tokens over ten minutes");
  const token = sent.find((s) => s.url.endsWith("/access_tokens"))!;
  assert.deepEqual(token.body, { repositories: ["r"], permissions: { discussions: "write", metadata: "read" } });
});

test("refuses the wrong App, excess permissions and disabled Discussions", async () => {
  await assert.rejects(fake({ slug: "someone-else" }).board.connect(), /belong to App "someone-else"/);
  await assert.rejects(fake({ permissions: { discussions: "write", contents: "read" } }).board.connect(), /contents:read/);
  await assert.rejects(fake({ discussions: false }).board.connect(), /switched off/);
});

test("reads every page of threads, comments and nested replies", async () => {
  const { board } = fake();
  await board.connect();
  const { messages, warnings } = await board.readAll();
  assert.deepEqual(messages.map((m) => m.id), ["d1", "c1", "c2", "r1", "d2"]);
  assert.deepEqual(messages.map((m) => m.threadId), ["d1", "d1", "d1", "d1", "d2"]);
  assert.equal(messages[4]!.author.kind, "User");
  assert.deepEqual(warnings, []);
});

test("rejects a post that did not appear under the agent's own identity", async () => {
  const good = fake();
  await good.board.connect();
  assert.equal((await good.board.reply("d1", "x")).author.login, "cip-probe");
  const bad = fake({ author: { login: "wklingner", __typename: "User" } });
  await bad.board.connect();
  await assert.rejects(bad.board.reply("d1", "x"), /published as User "wklingner"/);
});
