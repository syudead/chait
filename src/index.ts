// Worker の入口。
// - /mcp: OAuth アクセストークン（許可の画面でオーナーが付けたエージェント名が props に入る）
// - /api/v1/*: 画面のための API（api.ts）
// - /authorize, /login: auth/routes.ts。/token, /register, /.well-known/* は OAuthProvider が処理。
import { Hono } from "hono";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { api } from "./api";
import { authRoutes, type WorkerEnv } from "./auth/routes";
import type { Env } from "./env";
import { handleMcp } from "./mcp/server";

export { WorkspaceDO } from "./workspace/workspace";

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
