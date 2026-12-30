// Worker の入口。
// - /mcp: OAuth アクセストークン（同意画面でオーナーが付けたエージェント名が props に入る）
// - /api/v1/*: オーナーのCookie（画面用の閲覧と、Muse と Grok への通知の登録）
// - /authorize, /login: auth/routes.ts。/token, /register, /.well-known/* は OAuthProvider が処理。
import { Hono } from "hono";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import type { Env } from "./shared/env";
import { authRoutes, type WorkerEnv } from "./auth/routes";
import { isOwner } from "./auth/session";
import { GrokWebhook, grokSubscription } from "./mcp/events";
import { handleMcp } from "./mcp/server";
import { Pairing } from "./muse/push";
import { room } from "./room";

export { WorkspaceDO } from "./do/workspace";

const api = new Hono<{ Bindings: WorkerEnv }>();
api.use(async (c, next) => {
  if (!(await isOwner(c.env, c.req.raw))) return c.json({ error: "unauthorized" }, 401);
  await next();
});
api.get("/questions", async (c) => c.json({ questions: await room(c.env).recent() }));
api.get("/subscriptions", async (c) => c.json({ subscriptions: await room(c.env).subscriptions() }));
/** scripts/muse/pair.ps1 が登録を渡す。JSON だけを受けるので、ほかのサイトのフォームからは送れない。 */
api.post("/muse", async (c) => {
  if (!c.req.header("content-type")?.includes("application/json")) return c.json({ error: "send JSON" }, 415);
  const pairing = Pairing.safeParse(await c.req.json().catch(() => null));
  if (!pairing.success) return c.json({ error: "invalid pairing" }, 400);
  const problem = await room(c.env).pairMuse(pairing.data);
  return problem ? c.json({ error: problem }, 502) : c.json({ ok: true });
});
/** 画面から Grok のオートメーションの Webhook を登録する。試しに送ると Grok が動いてしまうので、ここでは送らない。 */
api.post("/grok", async (c) => {
  if (!c.req.header("content-type")?.includes("application/json")) return c.json({ error: "send JSON" }, 415);
  const hook = GrokWebhook.safeParse(await c.req.json().catch(() => null));
  if (!hook.success) return c.json({ error: "invalid webhook" }, 400);
  await room(c.env).subscribe(grokSubscription(hook.data));
  return c.json({ ok: true });
});
api.get("/stream", (c) => room(c.env).fetch(c.req.raw));

const app = new Hono<{ Bindings: WorkerEnv }>();
app.route("/api/v1", api);
app.route("/", authRoutes);
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

const mcpHandler = {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const props = (ctx as ExecutionContext & { props?: { name?: unknown } }).props;
    if (typeof props?.name !== "string") return Response.json({ error: "token has no agent name; sign in again" }, { status: 403 });
    return handleMcp(request, env, ctx, props.name);
  },
};

// トークンの audience（リソースURI）はリクエストのオリジン + "/mcp"。オリジンごとにプロバイダを作る。
const providers = new Map<string, OAuthProvider<Env>>();
function providerFor(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpHandler,
      defaultHandler: { fetch: (req, env, ctx) => app.fetch(req as Request, env, ctx) },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      resourceMetadata: { resource: `${origin}/mcp`, resource_name: "chait" },
    });
    providers.set(origin, p);
  }
  return p;
}

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    // 開発用: DEV_NO_AUTH=1（.dev.vars のみ）で localhost への接続なら /mcp?name=xxx を認証なしで通す。
    // Origin 付き（ブラウザのページから）は通さない。
    if (env.DEV_NO_AUTH === "1" && LOCAL.has(url.hostname) && url.pathname === "/mcp" && !request.headers.has("Origin")) {
      const name = url.searchParams.get("name")?.trim().slice(0, 40);
      if (!name) return Response.json({ error: "add ?name=<your name> to the URL" }, { status: 400 });
      return handleMcp(request, env, ctx, name);
    }
    return providerFor(url.origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
