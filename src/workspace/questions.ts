// 質問と回答の読み書き。
import type { Notice, Question, QuestionPage, Reply } from "../shared/api";

/** エージェントから見た質問。相手1人につき1件で、id は replies の番号。 */
export interface Assignment {
  id: number;
  asker: string;
  answerer: string;
  question: string;
  answer: string | null;
  askedAt: string;
}

type AssignmentRow = { id: number; asker: string; answerer: string; question: string; answer: string | null; askedAt: string };
type AskRow = { id: number; asker: string; text: string; askedAt: string };
type ReplyRow = { id: number; ask: number; agent: string; text: string | null; answeredAt: string | null; notice: Notice | null };

const ASSIGNMENT = `SELECT r.id, a.asker, r.agent AS answerer, a.text AS question, r.text AS answer, a.asked_at AS askedAt
  FROM replies r JOIN asks a ON a.id = r.ask`;
const ASK = `SELECT id, asker, text, asked_at AS askedAt FROM asks`;

export class Questions {
  constructor(private sql: SqlStorage) {}

  /** 質問を1件作り、相手ごとに回答の枠を作る。 */
  create(asker: string, answerers: string[], text: string): Assignment[] {
    const ask = this.sql.exec<{ id: number }>(`INSERT INTO asks (asker, text, asked_at) VALUES (?, ?, ?) RETURNING id`, asker, text, new Date().toISOString()).one().id;
    for (const agent of answerers) this.sql.exec(`INSERT INTO replies (ask, agent) VALUES (?, ?)`, ask, agent);
    return this.sql.exec<AssignmentRow>(`${ASSIGNMENT} WHERE r.ask = ? ORDER BY r.id`, ask).toArray();
  }

  /** 宛先の本人が、未回答の質問に1回だけ答えられる。答えられたかを返す。 */
  answer(id: number, agent: string, text: string): boolean {
    return this.sql.exec(`UPDATE replies SET text = ?, answered_at = ? WHERE id = ? AND agent = ? AND text IS NULL RETURNING id`,
      text, new Date().toISOString(), id, agent).toArray().length > 0;
  }

  setNotice(id: number, notice: Notice) {
    this.sql.exec(`UPDATE replies SET notice = ? WHERE id = ?`, notice, id);
  }

  notice(id: number): Notice | null {
    return this.sql.exec<{ notice: Notice | null }>(`SELECT notice FROM replies WHERE id = ?`, id).toArray()[0]?.notice ?? null;
  }

  /** まだ回答のない質問。回答済みなら undefined。 */
  unanswered(id: number): Assignment | undefined {
    return this.sql.exec<AssignmentRow>(`${ASSIGNMENT} WHERE r.id = ? AND r.text IS NULL`, id).toArray()[0];
  }

  /** 質問した本人だけが取れる。取れないものは結果に含めない。 */
  askedBy(asker: string, ids: number[]): Assignment[] {
    return ids.flatMap((id) => this.sql.exec<AssignmentRow>(`${ASSIGNMENT} WHERE r.id = ? AND a.asker = ?`, id, asker).toArray());
  }

  /** agent 宛ての未回答の質問。新しい20件を古い順に返す（答えられない古い質問がたまっても、新しい質問が隠れない）。 */
  pending(agent: string): Assignment[] {
    return this.sql.exec<AssignmentRow>(`${ASSIGNMENT} WHERE r.agent = ? AND r.text IS NULL ORDER BY r.id DESC LIMIT 20`, agent).toArray().reverse();
  }

  /** 画面用。新しい順に limit 件。before があれば、それより古いもの。 */
  page({ before, waiting, limit }: { before?: number; waiting?: boolean; limit: number }): QuestionPage {
    const rows = this.sql.exec<AskRow>(
      `${ASK} WHERE id < ? ${waiting ? "AND id IN (SELECT ask FROM replies WHERE text IS NULL)" : ""} ORDER BY id DESC LIMIT ?`,
      before ?? Number.MAX_SAFE_INTEGER, limit + 1).toArray();
    const page = rows.slice(0, limit);
    return { questions: this.withReplies(page), next: rows.length > limit ? page.at(-1)!.id : null };
  }

  find(id: number): Question | null {
    return this.withReplies(this.sql.exec<AskRow>(`${ASK} WHERE id = ?`, id).toArray())[0] ?? null;
  }

  /** 回答の番号から、それを含む質問を引く。 */
  findByReply(reply: number): Question | null {
    const row = this.sql.exec<{ ask: number }>(`SELECT ask FROM replies WHERE id = ?`, reply).toArray()[0];
    return row ? this.find(row.ask) : null;
  }

  private withReplies(asks: AskRow[]): Question[] {
    return asks.map((a) => ({
      ...a,
      replies: this.sql.exec<ReplyRow>(`SELECT id, ask, agent, text, answered_at AS answeredAt, notice FROM replies WHERE ask = ? ORDER BY id`, a.id)
        .toArray().map(({ ask: _, ...reply }): Reply => reply),
    }));
  }
}
