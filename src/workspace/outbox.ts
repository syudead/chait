// 送る通知の待ち行列。Durable Object のアラームで動き、失敗したら間隔をあけて送り直す。
import type { Channel, Outcome } from "../notify/channel";
import type { Notice } from "../shared/api";
import type { Assignment, Questions } from "./questions";

/** 失敗したときの再送間隔（秒）。使い切ったらあきらめる。 */
const RETRY = [5, 20, 80, 320];
/** 送っている途中で Durable Object が落ちたときに、送り直すまでの時間。 */
const SENDING_MS = 120_000;

type Delivery = { question: number; agent: string; subscription: string; attempts: number };

export class Outbox {
  private sql: SqlStorage;
  /** いま送っている通知（質問と送り先の組）。 */
  private sending = new Set<string>();

  constructor(
    private ctx: DurableObjectState,
    private questions: Questions,
    /** 送り先を引き受けるものを前から探す。 */
    private channels: Channel[],
    /** 通知の状態が変わったときに呼ぶ。 */
    private changed: (question: number) => void,
  ) {
    this.sql = ctx.storage.sql;
  }

  /** 質問を、相手の送り先すべてに送る予定に入れる。 */
  add(q: Assignment) {
    const targets = this.channels.flatMap((c) => c.targets(q.answerer));
    for (const target of targets) this.sql.exec(`INSERT INTO deliveries (question, agent, subscription, due) VALUES (?, ?, ?, ?)`, q.id, q.answerer, target, Date.now());
    this.questions.setNotice(q.id, q.answerer, targets.length ? "sending" : "none");
  }

  /** 送り先がなくなったので、そこへ送る予定をすべて消す。 */
  drop(target: string) {
    const dropped = this.sql.exec<{ question: number; agent: string }>(`DELETE FROM deliveries WHERE subscription = ? RETURNING question, agent`, target).toArray();
    for (const d of dropped) this.settle(d.question, d.agent, "failed");
  }

  async schedule() {
    const { due } = this.sql.exec<{ due: number | null }>(`SELECT MIN(due) AS due FROM deliveries`).one();
    if (due === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(due);
  }

  /** 期限の来た通知を送り始める。遅い相手がほかの相手への通知を止めないよう、終わりは待たない。 */
  async run() {
    const now = Date.now();
    for (const d of this.sql.exec<Delivery>(`SELECT question, agent, subscription, attempts FROM deliveries WHERE due <= ?`, now).toArray()) {
      this.sql.exec(`UPDATE deliveries SET due = ? WHERE question = ? AND subscription = ?`, now + SENDING_MS, d.question, d.subscription);
      const key = `${d.question} ${d.subscription}`;
      if (this.sending.has(key)) continue;
      this.sending.add(key);
      this.ctx.waitUntil(this.deliver(d).finally(() => this.sending.delete(key)));
    }
    await this.schedule();
  }

  private async deliver(d: Delivery) {
    const outcome = await this.send(d);
    const wait = RETRY[d.attempts];
    if (outcome === "gone") {
      this.drop(d.subscription);
    } else if (outcome === "retry" && wait !== undefined) {
      this.sql.exec(`UPDATE deliveries SET attempts = attempts + 1, due = ? WHERE question = ? AND subscription = ?`, Date.now() + wait * 1000, d.question, d.subscription);
    } else {
      if (outcome === "retry") console.error(`question ${d.question}: gave up notifying ${d.subscription}`);
      this.sql.exec(`DELETE FROM deliveries WHERE question = ? AND subscription = ?`, d.question, d.subscription);
      this.settle(d.question, d.agent, outcome === "sent" || outcome === "unknown" ? outcome : "failed");
    }
    await this.schedule();
  }

  private async send(d: Delivery): Promise<Outcome> {
    const q = this.questions.unanswered(d.question, d.agent);
    if (!q) return "sent"; // もう回答がある
    const channel = this.channels.find((c) => c.owns(d.subscription))!;
    try {
      return await channel.send(d.subscription, q);
    } catch (e) {
      console.error(`question ${d.question}: ${e instanceof Error ? e.message : e}`);
      return "retry";
    }
  }

  /** 送り先のどれか1つに届けば、届いたことにする。failed は、ほかに送る予定が残っていないときだけ。 */
  private settle(question: number, agent: string, result: Exclude<Notice, "none" | "sending">) {
    const now = this.questions.notice(question, agent);
    if (now === "sent" || (now === "unknown" && result === "failed")) return;
    if (result === "failed" && this.sql.exec(`SELECT 1 FROM deliveries WHERE question = ? AND agent = ?`, question, agent).toArray().length) return;
    this.questions.setNotice(question, agent, result);
    this.changed(question);
  }
}
