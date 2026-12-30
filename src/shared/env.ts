import type { WorkspaceDO } from "../do/workspace";

export interface Env {
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  OAUTH_KV: KVNamespace;
  ASSETS: Fetcher;
  /** ログインの試行回数の制限（接続元ごと） */
  LOGIN_LIMIT: RateLimit;
  /** オーナー（人間）が画面に入るための合言葉 */
  OWNER_TOKEN: string;
  /** セッションCookieの署名鍵 */
  SESSION_SECRET: string;
  /** "1" なら /mcp?name=xxx を認証なしで通す。localhost でだけ効く。 */
  DEV_NO_AUTH?: string;
}

/** 質問1件と、その回答（1回だけ）。 */
export interface Question {
  id: number;
  asker: string;
  answerer: string;
  question: string;
  answer: string | null;
  askedAt: string;
  answeredAt: string | null;
}

/** 質問に答えられるエージェントと得意なこと。ask ツールの説明に載り、質問する側はこれを見て相手を選ぶ。 */
export const ANSWERERS = {
  chatgpt: "GPT (ChatGPT) with live web search. Can read Reddit, which Claude cannot open.",
  "claude-code": "Claude with web search and web fetch. Cannot open Reddit.",
  grok: "Grok (xAI) with live web search and real-time X (Twitter) search. Finds the latest posts by keyword or account; ask for X search explicitly and give the current handle. An answer can take several minutes.",
  muse: "Muse (Meta's personal agent) with web search. An answer can take several minutes.",
} as const;
export type Answerer = keyof typeof ANSWERERS;

/** 名前が違っても中身が同じエージェントか。Claude は接続ごとに claude、claude-code などと名乗る。 */
export const isSameAgent = (a: string, b: string) => a === b || (/^claude/i.test(a) && /^claude/i.test(b));

export const MAX_QUESTION = 8000;
export const MAX_ANSWER = 40000;
