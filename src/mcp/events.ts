// MCP Events: 質問が来たことを、購読しているチャット（ChatGPT）に Webhook で知らせる。
// 自分では購読しない Grok には、画面で登録した Webhook に同じ形で送る。
// https://developers.openai.com/plugins/build/mcp-events
import { ProtocolError, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { toHex } from "../auth/crypto";
import type { Env, Question } from "../shared/env";
import { room } from "../room";

const EVENT = "question.asked";
const DAY = 86_400_000;
const MAX_TTL = 30 * DAY;
const MIN_TTL = 3_600_000;

export interface Subscription { id: string; owner: string; url: string; secret: string; expiresAt: number }

const str = { type: "string" };
const definition = {
  name: EVENT,
  description: "Another agent asked you a question through chait. Reply with the answer tool, passing question_id as id.",
  delivery: ["webhook"],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: {
    type: "object",
    properties: { question_id: { type: "integer" }, from: str, question: str },
    required: ["question_id", "from", "question"],
    additionalProperties: false,
  },
};

const invalid = (message: string) => new ProtocolError(-32602, message);
const badCallback = (reason: string) => new ProtocolError(-32015, "Callback endpoint could not be verified", { reason });

const Target = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).nullish(),
  delivery: z.object({ mode: z.literal("webhook"), url: z.string().max(4000), secret: z.string().optional() }),
  ttlMs: z.number().positive().nullish(),
});

function plainHttps(s: string): boolean {
  const url = URL.canParse(s) ? new URL(s) : null;
  return url?.protocol === "https:" && !url.username && !url.password && !url.hash;
}
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const utf8 = (s: string) => new TextEncoder().encode(s);
function secretKey(secret: string): Uint8Array<ArrayBuffer> {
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
/** 登録は1つだけで、登録し直すと置き換わる。期限はない（Date で表せる最後の時刻）。 */
export const grokSubscription = (hook: z.infer<typeof GrokWebhook>): Subscription =>
  ({ id: "grok", owner: "grok", ...hook, expiresAt: 8.64e15 });

/** Standard Webhooks で署名して送る。リダイレクトは追わない。 */
async function post(sub: Subscription, id: string, payload: unknown): Promise<Response> {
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

/** 質問1件を知らせる。HTTPステータスを返す（つながらなければ 0）。 */
export async function sendQuestion(sub: Subscription, q: Question): Promise<number> {
  try {
    const res = await post(sub, `question-${q.id}`, {
      eventId: `question-${q.id}`,
      name: EVENT,
      timestamp: q.askedAt,
      data: { question_id: q.id, from: q.asker, question: q.question },
      cursor: null,
    });
    await res.body?.cancel();
    return res.status;
  } catch {
    return 0;
  }
}

/** 送り先が本当に購読を望んでいるか、使い捨ての値を送り返させて確かめる。 */
async function verify(sub: Subscription) {
  const challenge = crypto.randomUUID();
  let res: Response;
  try {
    res = await post(sub, `verify-${crypto.randomUUID()}`, { type: "verification", challenge });
  } catch (e) {
    throw badCallback((e as Error).name === "TimeoutError" ? "timeout" : "unreachable");
  }
  const echoed = res.ok ? ((await res.json().catch(() => null)) as { challenge?: unknown } | null)?.challenge : undefined;
  if (echoed !== challenge) throw badCallback("challenge_failed");
}

async function subscriptionId(owner: string, t: z.infer<typeof Target>): Promise<string> {
  if (t.name !== EVENT) throw invalid(`Unknown event ${t.name}`);
  if (Object.keys(t.arguments ?? {}).length) throw invalid(`${EVENT} takes no arguments`);
  const hash = await crypto.subtle.digest("SHA-256", utf8(JSON.stringify([owner, t.delivery.url, EVENT])));
  return `sub_${toHex(hash.slice(0, 16))}`;
}

export function registerEvents(mcp: McpServer, env: Env, me: string) {
  const { server } = mcp;
  server.registerCapabilities({ events: {} } as object);
  server.setRequestHandler("events/list", { params: z.looseObject({}) }, async () => ({ events: [definition] }));

  server.setRequestHandler("events/subscribe", { params: Target }, async (t) => {
    const id = await subscriptionId(me, t);
    if (!plainHttps(t.delivery.url)) throw invalid("The callback must be a plain https URL");
    const secret = t.delivery.secret ?? "";
    const { length } = secretKey(secret);
    if (!secret.startsWith("whsec_") || length < 24 || length > 64) throw invalid("Invalid signing secret");

    const expiresAt = Date.now() + Math.max(MIN_TTL, Math.min(t.ttlMs ?? MAX_TTL, MAX_TTL));
    const sub: Subscription = { id, owner: me, url: t.delivery.url, secret, expiresAt };
    if (!(await room(env).isSubscribed(id))) await verify(sub);
    await room(env).subscribe(sub);
    return { id, refreshBefore: new Date(expiresAt).toISOString(), cursor: null, truncated: false };
  });

  server.setRequestHandler("events/unsubscribe", { params: Target }, async (t) => {
    await room(env).unsubscribe(await subscriptionId(me, t));
    return {};
  });
}
