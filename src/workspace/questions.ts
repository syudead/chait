// 質問と回答の読み書き。
import type { Notice, Question, Reply, Talk } from "../shared/api";

/** エージェントから見た質問。相手1人につき1件で、id は質問の番号（相手が複数でも同じ）。 */
export interface Assignment {
  id: number;
  asker: string;
  answerer: string;
  question: string;
  answer: string | null;
  askedAt: string;
}

/** 質問した本人に返すもの。 */
export interface Asked {
  replies: Assignment[];
  missing: number[];
}

type AssignmentRow = { id: number; asker: string; answerer: string; question: string; answer: string | null; askedAt: string };
type AskRow = { id: number; asker: string; text: string; askedAt: string };
type ReplyRow = { agent: string; text: string | null; answeredAt: string | null; notice: Notice | null };

const ASSIGNMENT = `SELECT a.id, a.asker, r.agent AS answerer, a.text AS question, r.text AS answer, a.asked_at AS askedAt
  FROM replies r JOIN asks a ON a.id = r.ask`;
const ASK = `SELECT id, asker, text, asked_at AS askedAt FROM asks`;
/** 会話に出る発言の、時刻と質問の番号。 */
const UTTERANCES = `(SELECT asked_at AS at, id AS ask FROM asks UNION ALL SELECT answered_at, ask FROM replies WHERE answered_at IS NOT NULL)`;
/** どの時刻よりも後ろに並ぶ文字列 */
const LATEST = "~";

export class Questions {
  constructor(private sql: SqlStorage) {}

  /** 質問を1件作り、相手ごとに回答の枠を作る。 */
  create(asker: string, answerers: string[], text: string): Assignment[] {
    const ask = this.sql.exec<{ id: number }>(`INSERT INTO asks (asker, text, asked_at) VALUES (?, ?, ?) RETURNING id`, asker, text, new Date().toISOString()).one().id;
    for (const agent of answerers) this.sql.exec(`INSERT INTO replies (ask, agent) VALUES (?, ?)`, ask, agent);
    return this.sql.exec<AssignmentRow>(`${ASSIGNMENT} WHERE r.ask = ? ORDER BY r.rowid`, ask).toArray();
  }

  /** 番号から質問を引く。番号が相手ごとに分かれていたころの番号も、それを含む質問になる。 */
  resolve(id: number): number | undefined {
    return this.sql.exec<{ id: number }>(`SELECT id FROM asks WHERE id = ?1 UNION ALL SELECT ask FROM aliases WHERE id = ?1`, id).toArray()[0]?.id;
  }

  /** 宛先の本人が、未回答の質問に1回だけ答えられる。答えられたかを返す。 */
  answer(id: number, agent: string, text: string): boolean {
    return this.sql.exec(`UPDATE replies SET text = ?, answered_at = ? WHERE ask = ? AND agent = ? AND text IS NULL RETURNING ask`,
      text, new Date().toISOString(), this.resolve(id) ?? null, agent).toArray().length > 0;
  }

  setNotice(id: number, agent: string, notice: Notice) {
    this.sql.exec(`UPDATE replies SET notice = ? WHERE ask = ? AND agent = ?`, notice, id, agent);
  }

  notice(id: number, agent: string): Notice | null {
    return this.sql.exec<{ notice: Notice | null }>(`SELECT notice FROM replies WHERE ask = ? AND agent = ?`, id, agent).toArray()[0]?.notice ?? null;
  }

  /** agent がまだ答えていない質問。回答済みなら undefined。 */
  unanswered(id: number, agent: string): Assignment | undefined {
    return this.sql.exec<AssignmentRow>(`${ASSIGNMENT} WHERE r.ask = ? AND r.agent = ? AND r.text IS NULL`, id, agent).toArray()[0];
  }

  /** 質問した本人だけが取れる。取れない番号は missing に入れる。from があれば、その相手の分だけ。 */
  askedBy(asker: string, ids: number[], from?: string[]): Asked {
    const replies = new Map<number, Assignment[]>();
    const missing: number[] = [];
    for (const id of ids) {
      const found = this.sql.exec<AssignmentRow>(`${ASSIGNMENT} WHERE r.ask = ? AND a.asker = ? ORDER BY r.rowid`, this.resolve(id) ?? null, asker)
        .toArray().filter((q) => !from || from.includes(q.answerer));
      if (found.length) replies.set(found[0]!.id, found);
      else missing.push(id);
    }
    return { replies: [...replies.values()].flat(), missing };
  }

  /** agent 宛ての未回答の質問。新しい20件を古い順に返す（答えられない古い質問がたまっても、新しい質問が隠れない）。 */
  pending(agent: string): Assignment[] {
    return this.sql.exec<AssignmentRow>(`${ASSIGNMENT} WHERE r.agent = ? AND r.text IS NULL ORDER BY r.ask DESC LIMIT 20`, agent).toArray().reverse();
  }

  /** 画面用。before より前の新しい発言 limit 件と、それを含む質問。 */
  talk(before = LATEST, limit: number): Talk {
    const times = this.sql.exec<{ at: string }>(`SELECT at FROM ${UTTERANCES} WHERE at < ? ORDER BY at DESC LIMIT ?`, before, limit + 1).toArray();
    const from = times.length > limit ? times[limit - 1]!.at : null;
    const asks = this.sql.exec<AskRow>(`${ASK} WHERE id IN (SELECT ask FROM ${UTTERANCES} WHERE at >= ? AND at < ?) ORDER BY id`, from ?? "", before).toArray();
    return { questions: this.withReplies(asks), from };
  }

  search(text: string, limit: number): Question[] {
    const number = /^\d{1,15}$/.test(text) ? this.resolve(Number(text)) : undefined;
    return this.withReplies(this.sql.exec<AskRow>(
      `${ASK} WHERE id = ?1 OR instr(lower(text), lower(?2)) OR id IN (SELECT ask FROM replies WHERE instr(lower(text), lower(?2))) ORDER BY id DESC LIMIT ?3`,
      number ?? null, text, limit).toArray());
  }

  find(id: number): Question | null {
    return this.withReplies(this.sql.exec<AskRow>(`${ASK} WHERE id = ?`, this.resolve(id) ?? null).toArray())[0] ?? null;
  }

  private withReplies(asks: AskRow[]): Question[] {
    return asks.map((a) => ({
      ...a,
      replies: this.sql.exec<ReplyRow>(`SELECT agent, text, answered_at AS answeredAt, notice FROM replies WHERE ask = ? ORDER BY rowid`, a.id).toArray() satisfies Reply[],
    }));
  }
}
