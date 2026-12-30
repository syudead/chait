// Webhook での通知。ChatGPT は MCP Events で自分から購読し（mcp/events.ts）、Grok はオーナーが画面で送り先を登録する。
// どちらも同じ形で送る。署名は Standard Webhooks。https://developers.openai.com/plugins/build/mcp-events
import { z } from "zod";
import type { Assignment } from "../workspace/questions";
import type { Channel, Outcome } from "./channel";

export const EVENT = "question.asked";

export interface Subscription { id: string; owner: string; url: string; secret: string; expiresAt: number }

/** Date で表せる最後の時刻。期限なしの意味で使う。 */
export const NEVER = 8.64e15;

export function plainHttps(s: string): boolean {
  const url = URL.canParse(s) ? new URL(s) : null;
  return url?.protocol === "https:" && !url.username && !url.password && !url.hash;
}
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const utf8 = (s: string) => new TextEncoder().encode(s);
export function secretKey(secret: string): Uint8Array<ArrayBuffer> {
  try {
    return Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  } catch {
    return new Uint8Array();
  }
}

/** 通知を受けて動く Grok のオートメーションの送り先。https://docs.grok.com/grok/automations/webhooks */
export const GrokWebhook = z.object({
  url: z.string().trim().max(4000).refine((u) => plainHttps(u)),
  secret: z.string().trim().max(200).refine((s) => s.startsWith("whsec_") && secretKey(s).length > 0),
});
/** 登録は1つだけで、登録し直すと置き換わる。 */
export const grokSubscription = (hook: z.infer<typeof GrokWebhook>): Subscription =>
  ({ id: "grok", owner: "grok", ...hook, expiresAt: NEVER });

/** 署名して送る。リダイレクトは追わない。 */
export async function post(sub: Subscription, id: string, payload: unknown): Promise<Response> {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("raw", secretKey(sub.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, utf8(`${id}.${timestamp}.${body}`));
  return fetch(sub.url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: {
      "Content-Type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${b64(new Uint8Array(mac))}`,
      "X-MCP-Subscription-Id": sub.id,
    },
    body,
  });
}

export class Webhooks implements Channel {
  constructor(private sql: SqlStorage) {}

  targets(agent: string): string[] {
    return this.active(agent).map((s) => s.id);
  }

  /** どの手段のものでもない送り先は、消された購読とみなしてここで引き受ける。 */
  owns(): boolean {
    return true;
  }

  async send(target: string, q: Assignment): Promise<Outcome> {
    const sub = this.sql.exec<Subscription & Record<string, SqlStorageValue>>(
      `SELECT * FROM subscriptions WHERE id = ? AND expiresAt > ?`, target, Date.now()).toArray()[0];
    if (!sub) return "gone";
    const res = await post(sub, `question-${q.id}`, {
      eventId: `question-${q.id}`,
      name: EVENT,
      timestamp: q.askedAt,
      data: { question_id: q.id, from: q.asker, question: q.question },
      cursor: null,
    });
    await res.body?.cancel();
    console.log(`question ${q.id}: webhook HTTP ${res.status}`);
    if (res.ok) return "sent";
    if (res.status === 410) {
      this.remove(sub.id); // 相手が購読をやめた
      return "gone";
    }
    return res.status === 413 ? "failed" : "retry"; // 413: 質問が大きすぎる
  }

  active(agent: string): Subscription[] {
    return this.sql.exec<Subscription & Record<string, SqlStorageValue>>(
      `SELECT * FROM subscriptions WHERE owner = ? AND expiresAt > ? ORDER BY expiresAt DESC`, agent, Date.now()).toArray();
  }

  has(id: string): boolean {
    return this.sql.exec(`SELECT 1 FROM subscriptions WHERE id = ? AND expiresAt > ?`, id, Date.now()).toArray().length > 0;
  }

  save(s: Subscription) {
    this.sql.exec(`DELETE FROM subscriptions WHERE expiresAt <= ?`, Date.now());
    this.sql.exec(`INSERT OR REPLACE INTO subscriptions (id, owner, url, secret, expiresAt) VALUES (?, ?, ?, ?, ?)`, s.id, s.owner, s.url, s.secret, s.expiresAt);
  }

  remove(id: string) {
    this.sql.exec(`DELETE FROM subscriptions WHERE id = ?`, id);
  }
}
