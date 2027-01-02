// 質問と回答を、話した順の発言に並べ替える。
import { AGENT_IDS, isSameAgent } from "../../src/shared/agents";
import type { Question, Reply } from "../../src/shared/api";
import { label } from "./format";

/** 発言1つ。reply が null なら質問そのもの。 */
export interface Utterance {
  key: string;
  question: Question;
  reply: Reply | null;
  by: string;
  text: string;
  at: string;
}

const HOUR = 3_600_000;

/** from 以降の発言を古い順に。 */
export function utterances(questions: Question[], from: string | null = null): Utterance[] {
  const all = questions.flatMap((question): Utterance[] => [
    { key: `${question.id}`, question, reply: null, by: question.asker, text: question.text, at: question.askedAt },
    ...question.replies.flatMap((reply) =>
      reply.text === null || reply.answeredAt === null ? []
        : [{ key: `${question.id} ${reply.agent}`, question, reply, by: reply.agent, text: reply.text, at: reply.answeredAt }]),
  ]);
  return all.filter((u) => from === null || u.at >= from).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.question.id - b.question.id));
}

/** 「ChatGPTとMuse」。ほかの全員に聞いていれば「みんな」。 */
export function addressees({ asker, replies }: Question): string {
  const names = replies.map((r) => r.agent);
  const others = AGENT_IDS.filter((id) => !isSameAgent(id, asker));
  return names.length > 1 && others.every((id) => names.includes(id)) ? "みんな" : names.map(label).join("と");
}

/** Markdown の記号を除いて1行にした文章。 */
export const plain = (text: string) =>
  text.replace(/^[ \t]*\|?[ \t]*:?-{3,}[-:| \t]*$/gm, "").replace(/^[ \t]*(#{1,6}|>|[*-])[ \t]+/gm, "").replace(/\*\*|`|\|/g, " ").replace(/\s+/g, " ").trim();

/** 質問の話題。最初の行の頭だけ。 */
export function topic({ text }: Question, length = 18): string {
  const line = text.split("\n").map(plain).find(Boolean) ?? "";
  const chars = [...line];
  return chars.length > length ? `${chars.slice(0, length).join("")}…` : line;
}

/**
 * まだ答えていない相手の様子。
 * thinking: 知らせてから間もない。late: 1時間たっても答えがない。unreached: 知らせが届いていない。
 */
export function mood(question: Question, reply: Reply, now: number): "thinking" | "late" | "unreached" {
  if (reply.notice === "none" || reply.notice === "failed") return "unreached";
  return now - Date.parse(question.askedAt) < HOUR ? "thinking" : "late";
}
export const silent = (question: Question, now: number, ...moods: ReturnType<typeof mood>[]) =>
  question.replies.filter((r) => r.text === null && moods.includes(mood(question, r, now))).map((r) => r.agent);
