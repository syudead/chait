// MCP Events: エージェント（ChatGPT）が、自分宛ての質問の通知を Webhook で購読する。送るのは notify/webhooks.ts。
// https://developers.openai.com/plugins/build/mcp-events
import { ProtocolError, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { toHex } from "../auth/crypto";
import type { Env } from "../env";
import { EVENT, plainHttps, post, secretKey, type Subscription } from "../notify/webhooks";
import { room } from "../workspace/room";

const DAY = 86_400_000;
const MAX_TTL = 30 * DAY;
const MIN_TTL = 3_600_000;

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
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([owner, t.delivery.url, EVENT])));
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
