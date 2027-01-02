// chait の状態を1か所で持つ Durable Object（SQLite）。質問と回答、通知の待ち行列、回答を待つ接続、画面への配信をつなぐ。
import { DurableObject } from "cloudflare:workers";
import type { z } from "zod";
import type { Env } from "../env";
import { MuseGadget } from "../notify/muse/channel";
import type { Pairing } from "../notify/muse/push";
import { NEVER, Webhooks, type Subscription } from "../notify/webhooks";
import { AGENTS, AGENT_IDS } from "../shared/agents";
import type { AgentStatus, Question, Talk } from "../shared/api";
import { Outbox } from "./outbox";
import { Questions, type Asked, type Assignment } from "./questions";
import { migrate } from "./schema";

export class WorkspaceDO extends DurableObject<Env> {
  private questions: Questions;
  private webhooks: Webhooks;
  private muse: MuseGadget;
  private outbox: Outbox;
  /** 回答を待っている wait() を起こす関数。 */
  private waiters = new Set<() => void>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage);
    this.questions = new Questions(ctx.storage.sql);
    this.webhooks = new Webhooks(ctx.storage.sql);
    this.muse = new MuseGadget(ctx.storage.kv);
    this.outbox = new Outbox(ctx, this.questions, [this.muse, this.webhooks], (id) => this.broadcast(id));
  }

  // ---- エージェントから ----

  /** 1つの質問を相手ごとに割り当て、通知を予定に入れる。回答も相手ごとに1回。 */
  async ask(asker: string, answerers: string[], question: string): Promise<Assignment[]> {
    const asked = this.ctx.storage.transactionSync(() => {
      const created = this.questions.create(asker, answerers, question);
      for (const q of created) this.outbox.add(q);
      return created;
    });
    this.broadcast(asked[0]!.id);
    await this.outbox.schedule();
    return asked;
  }

  /** 宛先の本人が1回だけ答えられる。答えられなければ false。 */
  answer(id: number, answerer: string, answer: string): boolean {
    if (!this.questions.answer(id, answerer, answer)) return false;
    this.broadcast(this.questions.resolve(id)!);
    for (const wake of this.waiters) wake();
    return true;
  }

  pending(answerer: string): Assignment[] {
    return this.questions.pending(answerer);
  }

  /** 自分のした質問の全部に回答がそろうか、ms たつまで待って返す。from があれば、その相手の回答だけを待つ。 */
  async wait(ids: number[], asker: string, ms: number, from?: string[]): Promise<Asked> {
    const until = Date.now() + ms;
    for (;;) {
      const asked = this.questions.askedBy(asker, ids, from);
      const left = until - Date.now();
      if (left <= 0 || asked.missing.length || asked.replies.every((q) => q.answer !== null)) return asked;
      await new Promise<void>((resolve) => {
        const wake = () => { clearTimeout(timer); this.waiters.delete(wake); resolve(); };
        const timer = setTimeout(wake, left);
        this.waiters.add(wake);
      });
    }
  }

  // ---- 通知先の登録 ----

  isSubscribed(id: string): boolean {
    return this.webhooks.has(id);
  }

  subscribe(s: Subscription) {
    this.webhooks.save(s);
  }

  async unsubscribe(id: string) {
    this.webhooks.remove(id);
    this.outbox.drop(id);
    await this.outbox.schedule();
  }

  pairMuse(pairing: z.infer<typeof Pairing>): Promise<string | null> {
    return this.muse.pair(pairing);
  }

  async alarm() {
    await this.outbox.run();
  }

  // ---- 画面から ----

  talk(before: string | undefined, limit: number): Talk {
    return this.questions.talk(before, limit);
  }

  search(text: string, limit: number): Question[] {
    return this.questions.search(text, limit);
  }

  find(id: number): Question | null {
    return this.questions.find(id);
  }

  /** 相手ごとに、質問が来たことを今知らせられるか。送り先はホスト名だけを返す。 */
  agents(): AgentStatus[] {
    return AGENT_IDS.map((id) => {
      const { push } = AGENTS[id];
      if (push === "gadget") return { id, push, notifiable: this.muse.paired, host: null, notifyUntil: null };
      const sub = this.webhooks.active(id)[0];
      return {
        id, push, notifiable: sub !== undefined,
        host: sub ? new URL(sub.url).host : null,
        notifyUntil: sub && sub.expiresAt !== NEVER ? new Date(sub.expiresAt).toISOString() : null,
      };
    });
  }

  /** 変わった質問を、開いている画面すべてに流す。 */
  private broadcast(id: number) {
    const sockets = this.ctx.getWebSockets();
    if (!sockets.length) return;
    const message = JSON.stringify(this.questions.find(id));
    for (const ws of sockets) {
      try { ws.send(message); } catch { /* 切断済み */ }
    }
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
