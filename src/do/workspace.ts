// 質問と回答を1行ずつ保存し、変化を WebSocket に流し、新しい質問を購読者に知らせる Durable Object（SQLite）。
import { DurableObject } from "cloudflare:workers";
import type { Env, Question } from "../shared/env";
import { sendQuestion, type Subscription } from "../mcp/events";
import { Unpaired, findVm, notifyMuse, type Device, type Pairing, type Store } from "../muse/push";
import type { z } from "zod";

/** 通知に失敗したときの再送間隔（秒）。使い切ったらあきらめる。 */
const RETRY = [5, 20, 80, 320];
/** deliveries での Muse の名前。Webhook の購読ではないので subscriptions には載らない。 */
const MUSE = "muse";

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
      if (answerer === "muse" && this.muse.get()) this.sql.exec(`INSERT INTO deliveries (question, subscription, due) VALUES (?, ?, ?)`, q.id, MUSE, Date.now());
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

  /** Muse に知らせ、Webhook の応答と同じ数字にする（0 は送り直す）。 */
  private async pushMuse(question: number): Promise<number> {
    const paired = this.muse.get()?.nodeId;
    // 同時にトークンを更新すると登録が無効になりうるので、1件ずつ送る
    const sending = this.museTurn.then(() => notifyMuse(this.muse, question));
    this.museTurn = sending;
    const outcome = await sending;
    console.log(`question ${question}: muse ${outcome}`);
    if (outcome === "unpaired" && this.muse.get()?.nodeId === paired) {
      console.error("muse: 登録が無効です。scripts/muse/pair.ps1 で登録し直してください");
      this.ctx.storage.kv.delete(MUSE);
    }
    return outcome === "not_sent" ? 0 : 200;
  }

  private async schedule() {
    const { due } = this.sql.exec<{ due: number | null }>(`SELECT MIN(due) AS due FROM deliveries`).one();
    if (due !== null) await this.ctx.storage.setAlarm(due);
  }

  /** 期限の来た通知を送る。回答済み・購読切れは送らずに捨てる。 */
  async alarm() {
    const now = Date.now();
    const due = this.sql.exec<{ question: number; subscription: string; attempts: number }>(`SELECT * FROM deliveries WHERE due <= ?`, now).toArray();
    await Promise.all(due.map(async (d) => {
      const q = this.sql.exec<Row>(`SELECT * FROM questions WHERE id = ? AND answer IS NULL`, d.question).toArray()[0];
      const sub = this.sql.exec<Subscription & Record<string, SqlStorageValue>>(`SELECT * FROM subscriptions WHERE id = ? AND expiresAt > ?`, d.subscription, now).toArray()[0];
      const status = q && d.subscription === MUSE ? await this.pushMuse(q.id) : q && sub ? await sendQuestion(sub, toQuestion(q)) : 200;
      console.log(`question ${d.question}: push HTTP ${status}`);
      if (status === 410) return this.unsubscribe(d.subscription);
      const wait = RETRY[d.attempts];
      if ((status >= 200 && status < 300) || status === 413 || wait === undefined) {
        if (status < 200 || status >= 300) console.error(`question ${d.question}: notification failed (HTTP ${status})`);
        this.sql.exec(`DELETE FROM deliveries WHERE question = ? AND subscription = ?`, d.question, d.subscription);
      } else {
        this.sql.exec(`UPDATE deliveries SET attempts = attempts + 1, due = ? WHERE question = ? AND subscription = ?`, Date.now() + wait * 1000, d.question, d.subscription);
      }
    }));
    await this.schedule();
  }

  /** 宛先の本人が、未回答の質問に1回だけ答えられる。それ以外は null。 */
  answer(id: number, answerer: string, answer: string): Question | null {
    const row = this.sql
      .exec<Row>(`UPDATE questions SET answer = ?, answered_at = ? WHERE id = ? AND answerer = ? AND answer IS NULL RETURNING *`,
        answer, new Date().toISOString(), id, answerer)
      .toArray()[0];
    return row ? this.changed(row) : null;
  }

  /** 質問した本人だけが取れる。取れないものは結果に含めない。 */
  get(ids: number[], asker: string): Question[] {
    return ids.flatMap((id) => this.sql.exec<Row>(`SELECT * FROM questions WHERE id = ? AND asker = ?`, id, asker).toArray().map(toQuestion));
  }

  /** answerer 宛ての未回答の質問（古い順）。 */
  pending(answerer: string): Question[] {
    return this.sql.exec<Row>(`SELECT * FROM questions WHERE answerer = ? AND answer IS NULL ORDER BY id LIMIT 20`, answerer).toArray().map(toQuestion);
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
