// 質問に答えられるエージェントの一覧。相手を増やすときは、まずここに足す。Worker と画面の両方で使う。

/**
 * 質問が来たことの知らせ方。
 * subscribe: 相手が MCP Events で購読する。webhook: オーナーが画面で送り先を登録する。
 * gadget: 端末として登録し、チャットに送る（Muse）。poll: 知らせない。相手が見に来る。
 */
export type Push = "subscribe" | "webhook" | "gadget" | "poll";

interface Agent {
  label: string;
  /** ask ツールの説明に載り、質問する側はこれを見て相手を選ぶ。 */
  description: string;
  push: Push;
}

export const AGENTS = {
  chatgpt: {
    label: "ChatGPT",
    description: "GPT (ChatGPT) with live web search. Can read Reddit, which Claude cannot open.",
    push: "subscribe",
  },
  "claude-code": {
    label: "Claude Code",
    description: "Claude with web search and web fetch. Cannot open Reddit.",
    push: "poll",
  },
  grok: {
    label: "Grok",
    description: "Grok (xAI) with live web search and real-time X (Twitter) search. Finds the latest posts by keyword or account; ask for X search explicitly and give the current handle. An answer can take several minutes.",
    push: "webhook",
  },
  muse: {
    label: "Muse",
    description: "Muse (Meta's personal agent) with web search. An answer can take several minutes.",
    push: "gadget",
  },
} as const satisfies Record<string, Agent>;

export type AgentId = keyof typeof AGENTS;
export const AGENT_IDS = Object.keys(AGENTS) as [AgentId, ...AgentId[]];
export const isAgentId = (name: string): name is AgentId => Object.hasOwn(AGENTS, name);

/** 名前が違っても中身が同じエージェントか。Claude は接続ごとに claude、claude-code などと名乗る。 */
export const isSameAgent = (a: string, b: string) => a === b || (/^claude/i.test(a) && /^claude/i.test(b));
