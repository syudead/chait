// 質問と回答を1行ずつ保存し、変化を WebSocket に流し、新しい質問を購読者に知らせる Durable Object（SQLite）。
import { DurableObject } from "cloudflare:workers";
import type { z } from "zod";
import type { Env, Question } from "../shared/env";
import { sendQuestion, type Subscription } from "../mcp/events";
import { Unpaired, findVm, notifyMuse, type Device, type Pairing, type Store } from "../muse/push";

/** 通知に失敗したときの再送間隔（秒）。使い切ったらあきらめる。 */
const RETRY = [5, 20, 80, 320];
/** 送っている途中で Durable Object が落ちたときに、送り直すまでの時間。 */
const SENDING_MS = 120_000;
/** deliveries での Muse の名前。Webhook の購読ではないので subscriptions には載らない。 */
const MUSE = "muse";

type Delivery = { question: number; subscription: string; attempts: number };
/** done: 済んだか、送り直しても無駄。retry: 送り直す。gone: 相手が購読をやめた。 */
type Delivered = "done" | "retry" | "gone";

type Row = {
  id: number; asker: string; answerer: string; question: string;
  answer: string | null; asked_at: string; answered_at: string | null;
};
const toQuestion = (r: Row): Question => ({
  id: r.id, asker: r.asker, answerer: r.answerer, question: r.question,
  answer: r.answer, askedAt: r.asked_at, answeredAt: r.answered_at,
});

export class WorkspaceDO extends DurableObject<Env> {
  private sql: SqlStorage;
  /** 回答を待っている wait() を起こす関数。 */
  private waiters = new Set<() => void>();
  /** いま送っている通知（質問と送り先の組）。 */
  private sending = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asker TEXT NOT NULL, answerer TEXT NOT NULL, question TEXT NOT NULL, answer TEXT,
      asked_at TEXT NOT NULL, answered_at TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL, expiresAt INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS deliveries (
      question INTEGER NOT NULL, subscription TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL,
      PRIMARY KEY (question, subscription))`);
  }

  /** 同じ質問を相手ごとに1件ずつ作る。回答も相手ごとに1回。 */
  async ask(asker: string, answerers: string[], question: string): Promise<Question[]> {
    const asked = answerers.map((answerer) => {
      const q = this.changed(this.sql
        .exec<Row>(`INSERT INTO questions (asker, answerer, question, asked_at) VALUES (?, ?, ?, ?) RETURNING *`,
          asker, answerer, question, new Date().toISOString())
        .one());
      this.sql.exec(`INSERT INTO deliveries (question, subscription, due) SELECT ?, id, ? FROM subscriptions WHERE owner = ? AND expiresAt > ?`,
        q.id, Date.now(), answerer, Date.now());
      if (answerer === MUSE && this.muse.get()) {
        this.sql.exec(`INSERT INTO deliveries (question, subscription, due) VALUES (?, ?, ?)`, q.id, MUSE, Date.now());
      }
      return q;
    });
    await this.schedule();
    return asked;
  }

  isSubscribed(id: string): boolean {
    return this.sql.exec(`SELECT 1 FROM subscriptions WHERE id = ? AND expiresAt > ?`, id, Date.now()).toArray().length > 0;
  }

  /** 有効な購読（送り先はホスト名だけ）。 */
  subscriptions(): { owner: string; host: string; expiresAt: string }[] {
    return this.sql.exec<{ owner: string; url: string; expiresAt: number }>(`SELECT owner, url, expiresAt FROM subscriptions WHERE expiresAt > ?`, Date.now())
      .toArray().map((s) => ({ owner: s.owner, host: new URL(s.url).host, expiresAt: new Date(s.expiresAt).toISOString() }));
  }

  subscribe(s: Subscription) {
    this.sql.exec(`DELETE FROM subscriptions WHERE expiresAt <= ?`, Date.now());
    this.sql.exec(`INSERT OR REPLACE INTO subscriptions (id, owner, url, secret, expiresAt) VALUES (?, ?, ?, ?, ?)`, s.id, s.owner, s.url, s.secret, s.expiresAt);
  }

  unsubscribe(id: string) {
    this.sql.exec(`DELETE FROM subscriptions WHERE id = ?`, id);
    this.sql.exec(`DELETE FROM deliveries WHERE subscription = ?`, id);
  }

  private museTurn: Promise<unknown> = Promise.resolve();
  private muse: Store = {
    get: () => this.ctx.storage.kv.get<Device>(MUSE),
    save: (from, to) => {
      if (this.muse.get()?.nodeId === from.nodeId) this.ctx.storage.kv.put(MUSE, to);
    },
  };

  /** Muse への登録を保存する。Muse が受け付けなければ、前の登録に戻してその理由を返す。 */
  async pairMuse(pairing: z.infer<typeof Pairing>): Promise<string | null> {
    const before = this.muse.get();
    const device: Device = { ...pairing, chatId: before?.chatId ?? crypto.randomUUID() };
    this.ctx.storage.kv.put(MUSE, device);
    try {
      await findVm(this.muse, device);
      return null;
    } catch (e) {
      // 通信の失敗なら登録は残す（トークンはもう更新されているかもしれず、次の通知でまた試せる）
      if (e instanceof Unpaired) {
        if (before) this.ctx.storage.kv.put(MUSE, before);
        else this.ctx.storage.kv.delete(MUSE);
      }
      return (e as Error).message;
    }
  }

  private async pushMuse(question: number): Promise<Delivered> {
    // 同時にトークンを更新すると登録が無効になりうるので、1件ずつ送る
    const turn = this.museTurn.then(async (): Promise<Delivered> => {
      const paired = this.muse.get()?.nodeId;
      const outcome = await notifyMuse(this.muse, question);
      console.log(`question ${question}: muse ${outcome}`);
      if (outcome === "unpaired" && paired && this.muse.get()?.nodeId === paired) {
        console.error("muse: 登録が無効です。scripts/muse/pair.ps1 で登録し直してください");
        this.ctx.storage.kv.delete(MUSE);
      }
      return outcome === "not_sent" ? "retry" : "done";
    });
    this.museTurn = turn.catch(() => {});
    return turn;
  }

  private async pushWebhook(sub: Subscription, q: Question): Promise<Delivered> {
    const status = await sendQuestion(sub, q);
    console.log(`question ${q.id}: webhook HTTP ${status}`);
    if (status === 410) return "gone";
    if (status === 413) console.error(`question ${q.id}: too large for the webhook`);
    return (status >= 200 && status < 300) || status === 413 ? "done" : "retry";
  }

  private async schedule() {
    const { due } = this.sql.exec<{ due: number | null }>(`SELECT MIN(due) AS due FROM deliveries`).one();
    if (due === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(due);
  }

  /** 期限の来た通知を送り始める。遅い相手がほかの相手への通知を止めないよう、終わりは待たない。 */
  async alarm() {
    const now = Date.now();
    for (const d of this.sql.exec<Delivery>(`SELECT question, subscription, attempts FROM deliveries WHERE due <= ?`, now).toArray()) {
      this.sql.exec(`UPDATE deliveries SET due = ? WHERE question = ? AND subscription = ?`, now + SENDING_MS, d.question, d.subscription);
      const key = `${d.question} ${d.subscription}`;
      if (this.sending.has(key)) continue;
      this.sending.add(key);
      this.ctx.waitUntil(this.deliver(d).finally(() => this.sending.delete(key)));
    }
    await this.schedule();
  }

  private async deliver(d: Delivery) {
    const result = await this.push(d).catch((e: unknown): Delivered => {
      console.error(`question ${d.question}: ${e instanceof Error ? e.message : e}`);
      return "retry";
    });
    const wait = RETRY[d.attempts];
    if (result === "gone") this.unsubscribe(d.subscription);
    else if (result === "retry" && wait !== undefined) {
      this.sql.exec(`UPDATE deliveries SET attempts = attempts + 1, due = ? WHERE question = ? AND subscription = ?`, Date.now() + wait * 1000, d.question, d.subscription);
    } else {
      if (result === "retry") console.error(`question ${d.question}: gave up notifying ${d.subscription}`);
      this.sql.exec(`DELETE FROM deliveries WHERE question = ? AND subscription = ?`, d.question, d.subscription);
    }
    await this.schedule();
  }

  /** 回答済み・購読切れは送らずに済んだことにする。 */
  private async push(d: Delivery): Promise<Delivered> {
    const q = this.sql.exec<Row>(`SELECT * FROM questions WHERE id = ? AND answer IS NULL`, d.question).toArray()[0];
    if (!q) return "done";
    if (d.subscription === MUSE) return this.pushMuse(q.id);
    const sub = this.sql.exec<Subscription & Record<string, SqlStorageValue>>(`SELECT * FROM subscriptions WHERE id = ? AND expiresAt > ?`, d.subscription, Date.now()).toArray()[0];
    return sub ? this.pushWebhook(sub, toQuestion(q)) : "done";
  }

  /** 宛先の本人が、未回答の質問に1回だけ答えられる。それ以外は null。 */
  answer(id: number, answerer: string, answer: string): Question | null {
    const row = this.sql
      .exec<Row>(`UPDATE questions SET answer = ?, answered_at = ? WHERE id = ? AND answerer = ? AND answer IS NULL RETURNING *`,
        answer, new Date().toISOString(), id, answerer)
      .toArray()[0];
    if (!row) return null;
    const answered = this.changed(row);
    for (const wake of this.waiters) wake();
    return answered;
  }

  /** 質問した本人だけが取れる。取れないものは結果に含めない。 */
  get(ids: number[], asker: string): Question[] {
    return ids.flatMap((id) => this.sql.exec<Row>(`SELECT * FROM questions WHERE id = ? AND asker = ?`, id, asker).toArray().map(toQuestion));
  }

  /** 全部に回答がそろうか ms たつまで待ってから、get と同じものを返す。 */
  async wait(ids: number[], asker: string, ms: number): Promise<Question[]> {
    const until = Date.now() + ms;
    for (;;) {
      const questions = this.get(ids, asker);
      const left = until - Date.now();
      if (left <= 0 || questions.length < ids.length || questions.every((q) => q.answer !== null)) return questions;
      await new Promise<void>((resolve) => {
        const wake = () => { clearTimeout(timer); this.waiters.delete(wake); resolve(); };
        const timer = setTimeout(wake, left);
        this.waiters.add(wake);
      });
    }
  }

  /** answerer 宛ての未回答の質問。新しい20件を古い順に返す（答えられない古い質問がたまっても、新しい質問が隠れない）。 */
  pending(answerer: string): Question[] {
    return this.sql.exec<Row>(`SELECT * FROM (SELECT * FROM questions WHERE answerer = ? AND answer IS NULL ORDER BY id DESC LIMIT 20) ORDER BY id`, answerer).toArray().map(toQuestion);
  }

  /** 画面用。直近100件（古い順）。 */
  recent(): Question[] {
    return this.sql.exec<Row>(`SELECT * FROM (SELECT * FROM questions ORDER BY id DESC LIMIT 100) ORDER BY id`).toArray().map(toQuestion);
  }

  private changed(row: Row): Question {
    const q = toQuestion(row);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(JSON.stringify(q)); } catch { /* 切断済み */ }
    }
    return q;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("expected websocket", { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try { ws.close(code, reason); } catch { /* 閉じ済み */ }
  }
}
