// 画面と Worker がやり取りする形（/api/v1/*）。
import type { AgentId, Push } from "./agents";

/**
 * 回答者への通知の状態。
 * none: 送り先がない。sending: 送信中か再送待ち。sent: 届いた。
 * unknown: 送ったが、届いたか分からない。failed: 届かなかった。
 */
export type Notice = "none" | "sending" | "sent" | "unknown" | "failed";

/** 相手1人分の回答。text が null なら回答待ち。id はエージェントが質問を指すのに使う番号。 */
export interface Reply {
  id: number;
  agent: string;
  text: string | null;
  answeredAt: string | null;
  /** 通知の記録を始める前の質問では null */
  notice: Notice | null;
}

/** 質問1回分。相手が複数なら replies も複数になる。 */
export interface Question {
  id: number;
  asker: string;
  text: string;
  askedAt: string;
  replies: Reply[];
}

export interface QuestionPage {
  questions: Question[];
  /** これより古い質問があるときの、次の before */
  next: number | null;
}

/** エージェントが OAuth で chait につながっている許可1件。 */
export interface Connection {
  name: string;
  app: string | null;
  connectedAt: string;
  expiresAt: string;
}

export interface AgentStatus {
  id: AgentId;
  push: Push;
  /** 質問が来たことを今知らせられるか */
  notifiable: boolean;
  /** 通知先のホスト名（Webhook のとき） */
  host: string | null;
  /** 通知の期限（期限がなければ null） */
  notifyUntil: string | null;
}

export interface AgentsResponse {
  agents: AgentStatus[];
  connections: Connection[];
}
