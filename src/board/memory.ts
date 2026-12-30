import type { Author, Board, BoardMessage, BoardStatus } from "./board.ts";

/** In-process board for tests. Several MemoryBoards can share one `store`. */
export class MemoryBoard implements Board {
  readonly login: string;
  readonly store: BoardMessage[];
  status: BoardStatus;

  constructor(login: string, store: BoardMessage[] = [], status: BoardStatus = { live: false, private: true }) {
    this.login = login;
    this.store = store;
    this.status = status;
  }
  async connect() { return this.status; }
  async readAll() { return { messages: structuredClone(this.store), warnings: [] }; }
  async createThread(title: string, body: string) {
    return this.put({ login: this.login, kind: "Bot" }, body, undefined, title);
  }
  async reply(threadId: string, body: string) {
    return this.put({ login: this.login, kind: "Bot" }, body, threadId);
  }
  /** Lets tests post as anyone, including outsiders. */
  put(author: Author, body: string, threadId?: string, title?: string): BoardMessage {
    const id = `m${this.store.length + 1}`;
    const thread = threadId ? this.store.find((m) => m.id === threadId && m.opening) : undefined;
    if (threadId && !thread) throw new Error("no such thread");
    const m: BoardMessage = {
      id, threadId: threadId ?? id, threadTitle: thread?.threadTitle ?? title ?? "", opening: !threadId,
      body, author, createdAt: new Date().toISOString(), url: `memory:${id}`,
    };
    this.store.push(m);
    return structuredClone(m);
  }
}
