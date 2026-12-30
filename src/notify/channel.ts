import type { Assignment } from "../workspace/questions";

/**
 * 1回送った結果。sent: 届いた。unknown: 送ったが、届いたか分からないので送り直さない。
 * retry: 送り直す。failed: 送り直しても無駄。gone: 送り先がなくなった。
 */
export type Outcome = "sent" | "unknown" | "retry" | "failed" | "gone";

/** 質問が来たことを相手に知らせる手段。送り先は文字列で表し、deliveries.subscription に入る。 */
export interface Channel {
  /** agent への今の送り先 */
  targets(agent: string): string[];
  owns(target: string): boolean;
  send(target: string, question: Assignment): Promise<Outcome>;
}
