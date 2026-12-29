// Worker の入口。
// - /mcp: OAuth アクセストークン（同意画面でオーナーが付けたエージェント名が props に入る）
// - /api/v1/*: オーナーのCookie（画面用、閲覧のみ）
// - /authorize, /login: auth/routes.ts。/token, /register, /.well-known/* は OAuthProvider が処理。
import { Hono } from "hono";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import type { Env } from "./shared/env";
import { authRoutes, type WorkerEnv } from "./auth/routes";
import { readOwnerSession } from "./auth/session";
import { handleMcp } from "./mcp/server";
import { room } from "./room";

export { WorkspaceDO } from "./do/workspace";

const api = new Hono<{ Bindings: WorkerEnv }>();
api.use(async (c, next) => {
  if (!(await readOwnerSession(c.env, c.req.raw))) return c.json({ error: "unauthorized" }, 401);
  await next();
});
api.get("/questions", async (c) => c.json({ questions: await room(c.env).recent() }));
api.get("/subscriptions", async (c) => c.json({ subscriptions: await room(c.env).subscriptions() }));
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

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    // 開発用: DEV_NO_AUTH=1（.dev.vars のみ。本番には設定しない）なら /mcp?name=xxx を認証なしで通す。
    // Origin 付き（ブラウザのページから）は通さない。
    if (env.DEV_NO_AUTH === "1" && url.pathname === "/mcp" && !request.headers.has("Origin")) {
      const name = url.searchParams.get("name")?.trim().slice(0, 40);
      if (!name) return Response.json({ error: "add ?name=<your name> to the URL" }, { status: 400 });
      return handleMcp(request, env, ctx, name);
    }
    return providerFor(url.origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
