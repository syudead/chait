// 担当: api。オーナーログイン（POST /login, /logout）と OAuth 同意画面（/authorize）。
import { Hono } from "hono";
import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import type { Actor, Agent } from "../shared/contract";
import { workspaceStub } from "../api/workspace";
import { checkOwnerToken, clearSessionCookie, createSessionCookie, readOwnerSession } from "./session";
import type { WorkerEnv } from "./actor";

type AppEnv = { Bindings: WorkerEnv };
export const authRoutes = new Hono<AppEnv>();

const esc = (v: string) => v.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const isSecure = (req: Request) => new URL(req.url).protocol === "https:";
/** 同一オリジンの相対パスだけ許す（オープンリダイレクト防止）。 */
const safeNext = (n: unknown) => (typeof n === "string" && n.startsWith("/") && !n.startsWith("//") && !n.startsWith("/\\") ? n : "/");

const HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "Cache-Control": "no-store",
};
const page = (title: string, body: string, status = 200) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>` +
      `<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}label,select,input,button{display:block;margin:.5rem 0}</style>${body}`,
    { status, headers: HTML_HEADERS },
  );

function loginForm(next: string, error?: string) {
  return page(
    "Sign in",
    `<h1>Owner sign-in</h1>${error ? `<p style="color:#b00">${esc(error)}</p>` : ""}
<form method="post" action="/login">
<input type="hidden" name="next" value="${esc(next)}">
<label>Owner token <input type="password" name="token" autocomplete="current-password" required></label>
<button type="submit">Sign in</button></form>`,
    error ? 401 : 200,
  );
}

authRoutes.get("/login", (c) => loginForm(safeNext(c.req.query("next"))));

/** JSON {token} → 200 {ok:true} + Cookie。フォーム送信（同意画面からの誘導）は next へ 303。 */
authRoutes.post("/login", async (c) => {
  const ct = c.req.header("content-type") ?? "";
  const isForm = ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data");
  let token: unknown;
  let next = "/";
  if (isForm) {
    const f = await c.req.formData();
    token = f.get("token");
    next = safeNext(f.get("next"));
  } else {
    try {
      token = ((await c.req.json()) as { token?: unknown })?.token;
    } catch {
      token = undefined;
    }
  }
  if (!(await checkOwnerToken(c.env, token))) {
    if (isForm) return loginForm(next, "Invalid token");
    return c.json({ error: { code: "unauthorized", message: "invalid token" } }, 401);
  }
  const cookie = await createSessionCookie(c.env, isSecure(c.req.raw));
  if (isForm) return new Response(null, { status: 303, headers: { Location: next, "Set-Cookie": cookie } });
  return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json", "Set-Cookie": cookie } });
});

authRoutes.post("/logout", (c) =>
  new Response(JSON.stringify({ ok: true }), {
    headers: { "Content-Type": "application/json", "Set-Cookie": clearSessionCookie(isSecure(c.req.raw)) },
  }),
);

// ---- OAuth 同意画面 ----
function ownerActor(env: WorkerEnv): Actor {
  return { kind: "owner", ownerId: "owner", workspaceId: env.DEFAULT_WORKSPACE || "default" };
}

function oauthError(e: unknown): Response {
  if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
  if (e instanceof AuthorizationError) return page("Authorization error", `<h1>Authorization error</h1><p>${esc(e.description ?? e.code)}</p>`, 400);
  if (e instanceof CimdFetchError) return page("Authorization error", `<h1>This app could not be verified.</h1>`, 400);
  throw e;
}

authRoutes.get("/authorize", async (c) => {
  if (!(await readOwnerSession(c.env, c.req.raw))) {
    const u = new URL(c.req.url);
    return c.redirect(`/login?next=${encodeURIComponent(u.pathname + u.search)}`, 302);
  }
  const oauth = c.env.OAUTH_PROVIDER!;
  try {
    const req = await oauth.parseAuthRequest(c.req.raw);
    const details = await oauth.describeConsent(req);
    const owner = ownerActor(c.env);
    const agents = await workspaceStub(c.env, owner.workspaceId).listAgents(owner);
    const active = agents.ok ? agents.value.filter((a: Agent) => a.status === "active") : [];
    const consent = await oauth.beginConsent(req);
    const options = active.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.tags.join(", "))})</option>`).join("");
    const body = `<h1>Connect ${esc(details.clientName)}</h1>
<p>${details.clientDomain ? `Published by <strong>${esc(details.clientDomain)}</strong>.` : "This app registered itself; its name is not verified."}
Access will be sent to <strong>${esc(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>" : ""}
${active.length === 0 ? "<p>No active agents are registered. Register an agent first.</p>" : ""}
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${esc(consent.handle)}">
<label>Act as agent <select name="agentId" required>${options}</select></label>
<button name="decision" value="approve"${active.length ? "" : " disabled"}>Allow</button>
<button name="decision" value="deny">Deny</button></form>`;
    const res = page("Authorize", body);
    consent.headers.forEach((v, k) => {
      if (k.toLowerCase() === "content-type") return;
      res.headers.append(k, v);
    });
    return res;
  } catch (e) {
    return oauthError(e);
  }
});

authRoutes.post("/authorize", async (c) => {
  if (!(await readOwnerSession(c.env, c.req.raw))) return page("Sign-in required", "<h1>Sign-in required</h1>", 401);
  const oauth = c.env.OAUTH_PROVIDER!;
  try {
    const form = await c.req.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(c.req.raw, handle);
      denied.headers.set("Location", denied.redirectTo);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const agentId = String(form.get("agentId") ?? "");
    const owner = ownerActor(c.env);
    const agent = await workspaceStub(c.env, owner.workspaceId).getAgent(owner, agentId);
    if (!agent.ok || agent.value.status !== "active") return page("Unknown agent", "<h1>Unknown or disabled agent</h1>", 400);
    const approved = await oauth.approveConsent(c.req.raw, handle);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: "owner",
      metadata: { agentId, agentName: agent.value.name },
      scope: approved.request.scope,
      props: { agentId, workspaceId: owner.workspaceId },
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    return oauthError(e);
  }
});
