// 担当: api。リクエストから Actor を解決する（Bearer: OAuthアクセストークン or 固定APIキー / Cookie: オーナー）。
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Actor } from "../shared/contract";
import type { Env } from "../shared/env";
import { isApiKeyShape, lookupApiKey } from "./keys";
import { readOwnerSession } from "./session";

/** OAuthProvider が defaultHandler 呼び出し前に env.OAUTH_PROVIDER を入れる。 */
export type WorkerEnv = Env & { OAUTH_PROVIDER?: OAuthHelpers };

export interface AgentProps {
  agentId: string;
  workspaceId: string;
}

export function isAgentProps(p: unknown): p is AgentProps {
  return !!p && typeof (p as AgentProps).agentId === "string" && typeof (p as AgentProps).workspaceId === "string";
}

export function agentActor(p: AgentProps): Actor {
  return { kind: "agent", agentId: p.agentId, workspaceId: p.workspaceId };
}

export function bearerToken(request: Request): string | null {
  const h = request.headers.get("Authorization");
  const m = h ? /^Bearer[\t ]+([^\s,]+)$/i.exec(h) : null;
  return m ? m[1]! : null;
}

/** OAuth トークンの audience がこのオリジン配下か。 */
function audienceOk(aud: string | string[] | undefined, origin: string): boolean {
  if (aud === undefined) return true;
  const list = Array.isArray(aud) ? aud : [aud];
  return list.some((a) => a === origin || a.startsWith(origin + "/"));
}

/**
 * Bearer があればそれだけで判定（無効なら null。Cookieへフォールバックしない）。
 * Bearer が無ければオーナーCookie。
 */
export async function resolveActor(env: WorkerEnv, request: Request): Promise<Actor | null> {
  const token = bearerToken(request);
  if (token) {
    if (isApiKeyShape(token)) {
      const rec = await lookupApiKey(env, token);
      return rec ? agentActor(rec) : null;
    }
    if (token.split(":").length === 3 && env.OAUTH_PROVIDER) {
      const summary = await env.OAUTH_PROVIDER.unwrapToken<AgentProps>(token);
      if (!summary || summary.expiresAt < Date.now() / 1000) return null;
      if (!audienceOk(summary.audience, new URL(request.url).origin)) return null;
      return isAgentProps(summary.grant.props) ? agentActor(summary.grant.props) : null;
    }
    return null;
  }
  const owner = await readOwnerSession(env, request);
  return owner ? { kind: "owner", ownerId: owner, workspaceId: env.DEFAULT_WORKSPACE || "default" } : null;
}
