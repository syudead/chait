// 担当: api。Worker の入口（OAuthプロバイダ、/mcp、/api/v1、/login、静的アセット）。
//
// 認証の流れ:
// - OAuthProvider が /token, /register, /.well-known/* を処理し、/mcp を保護する。
//   /mcp の Bearer は OAuth アクセストークン（KV）→ 見つからなければ resolveExternalToken で固定APIキー（ck_...）。
// - /api/v1/* は defaultHandler（Hono）側で resolveActor が Bearer（APIキー or OAuthトークンを unwrapToken）か
//   オーナーCookie を判定する（オーナー用RESTがCookie認証なので apiRoute にはしない）。
// - リソースURI（トークンの audience）はリクエストのオリジン + "/mcp"。オリジンごとにプロバイダを作ってキャッシュする。
import { Hono } from "hono";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import type { Env } from "./shared/env";
import api from "./api/rest";
import { authRoutes } from "./auth/routes";
import { agentActor, isAgentProps, type WorkerEnv } from "./auth/actor";
import { lookupApiKey } from "./auth/keys";
import { handleMcp } from "./mcp/server";
import { errorResponse } from "./api/workspace";

export { WorkspaceDO } from "./do/workspace";

const app = new Hono<{ Bindings: WorkerEnv }>();
app.get("/api/v1/health", (c) => c.json({ ok: true }));
app.route("/api/v1", api);
app.route("/", authRoutes);
app.all("*", (c) => (c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : c.notFound()));

const mcpApiHandler: ExportedHandler<Env> & { fetch: NonNullable<ExportedHandler<Env>["fetch"]> } = {
  fetch(request, env, ctx) {
    const props = (ctx as ExecutionContext & { props?: unknown }).props;
    if (!isAgentProps(props)) return errorResponse("forbidden", "token is not bound to an agent");
    return handleMcp(request as Request, env, ctx, agentActor(props));
  },
};

const providers = new Map<string, OAuthProvider<Env>>();

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** OAuth のリソースURIは https 必須（http はループバックのみ可）。http の非ループバックは https 表記に寄せる。 */
function canonicalOrigin(url: URL): string {
  return url.protocol === "http:" && !LOOPBACK.has(url.hostname) ? `https://${url.host}` : url.origin;
}

function providerFor(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (p) return p;
  const resource = `${origin}/mcp`;
  p = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: mcpApiHandler,
    defaultHandler: { fetch: (req, env, ctx) => app.fetch(req as Request, env, ctx) },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    resourceMetadata: { resource, resource_name: "chait" },
    // 固定APIキーは OAuth の KV に無いので、ここで検証して同じ props 形で渡す。
    resolveExternalToken: async ({ token, env }) => {
      const rec = await lookupApiKey(env, token);
      return rec ? { props: { agentId: rec.agentId, workspaceId: rec.workspaceId }, audience: resource } : null;
    },
  });
  providers.set(origin, p);
  return p;
}

export default {
  fetch(request, env, ctx) {
    return providerFor(canonicalOrigin(new URL(request.url))).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
