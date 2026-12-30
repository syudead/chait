// 画面のための API（/api/v1/*）。オーナーのCookieが要る。形は shared/api.ts。
import { Hono, type Context } from "hono";
import type { WorkerEnv } from "./auth/routes";
import { connections } from "./auth/connections";
import { isOwner } from "./auth/session";
import { GrokWebhook, grokSubscription } from "./notify/webhooks";
import { Pairing } from "./notify/muse/push";
import type { AgentsResponse } from "./shared/api";
import { room } from "./workspace/room";

const PAGE_SIZE = 40;

type AppEnv = { Bindings: WorkerEnv };
export const api = new Hono<AppEnv>();

api.use(async (c, next) => {
  if (!(await isOwner(c.env, c.req.raw))) return c.json({ error: "unauthorized" }, 401);
  await next();
});

const positive = (v: string | undefined) => (v && /^[1-9]\d{0,14}$/.test(v) ? Number(v) : undefined);
/** JSON だけを受けるので、ほかのサイトのフォームからは送れない。 */
const json = (c: Context<AppEnv>) =>
  c.req.header("content-type")?.includes("application/json") ? c.req.json().catch(() => null) : null;

/** 新しい順。?before=<id> でその前のページ、?waiting=1 で回答待ちだけ。 */
api.get("/questions", async (c) =>
  c.json(await room(c.env).page({ before: positive(c.req.query("before")), waiting: c.req.query("waiting") === "1", limit: PAGE_SIZE })));

api.get("/questions/:id", async (c) => {
  const id = positive(c.req.param("id"));
  const question = id ? await room(c.env).find(id) : null;
  return question ? c.json(question) : c.json({ error: "not found" }, 404);
});

/** 質問と回答の変化を WebSocket で流す。 */
api.get("/stream", (c) => room(c.env).fetch(c.req.raw));

api.get("/agents", async (c) => {
  const [agents, connected] = await Promise.all([room(c.env).agents(), connections(c.env.OAUTH_PROVIDER!)]);
  return c.json({ agents, connections: connected } satisfies AgentsResponse);
});

/** scripts/muse/pair.ps1 が登録を渡す。 */
api.post("/muse", async (c) => {
  const pairing = Pairing.safeParse(await json(c));
  if (!pairing.success) return c.json({ error: "invalid pairing" }, 400);
  const problem = await room(c.env).pairMuse(pairing.data);
  return problem ? c.json({ error: problem }, 502) : c.json({ ok: true });
});

/** 画面から Grok のオートメーションの Webhook を登録する。試しに送ると Grok が動いてしまうので、ここでは送らない。 */
api.post("/grok", async (c) => {
  const hook = GrokWebhook.safeParse(await json(c));
  if (!hook.success) return c.json({ error: "invalid webhook" }, 400);
  await room(c.env).subscribe(grokSubscription(hook.data));
  return c.json({ ok: true });
});
