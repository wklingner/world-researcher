export interface Author { login: string; kind: "Bot" | "User" | "Unknown" }

export interface BoardMessage {
  id: string;
  threadId: string;
  threadTitle: string;
  /** True for the message that opened the thread. */
  opening: boolean;
  body: string;
  author: Author;
  createdAt: string;
  url: string;
}

export interface BoardStatus {
  /** A live board reaches real GitHub; stricter rules apply (see cycle.ts). */
  live: boolean;
  private: boolean;
}

/** One participant's connection to the board. Its identity is fixed when it is created. */
export interface Board {
  readonly login: string;
  connect(): Promise<BoardStatus>;
  readAll(): Promise<{ messages: BoardMessage[]; warnings: string[] }>;
  createThread(title: string, body: string): Promise<BoardMessage>;
  reply(threadId: string, body: string): Promise<BoardMessage>;
}
