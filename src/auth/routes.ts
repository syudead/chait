// サインイン（/login, /logout）と OAuth の許可（/authorize）。
import { Hono } from "hono";
import { AuthorizationError, CimdFetchError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Env } from "../env";
import { OWNER } from "./connections";
import { chosenName, consentPage, loginPage, messagePage } from "./pages";
import { checkOwnerToken, clearSessionCookie, createSessionCookie, isOwner } from "./session";

/** OAuthProvider が defaultHandler 呼び出し前に env.OAUTH_PROVIDER を入れる。 */
export type WorkerEnv = Env & { OAUTH_PROVIDER?: OAuthHelpers };

export const authRoutes = new Hono<{ Bindings: WorkerEnv }>();

const isSecure = (req: Request) => new URL(req.url).protocol === "https:";
/** 同一オリジンの相対パスだけ許す（オープンリダイレクト防止）。 */
const safeNext = (n: unknown) => {
  // ブラウザと同じ規則で読んでから比べる（"/<タブ>/example.com" なども外部とみなせる）
  const base = "http://chait.invalid";
  const url = typeof n === "string" && URL.canParse(n, base) ? new URL(n, base) : null;
  // "/.//example.com" は同じオリジンでも、パスだけにすると外部を指す
  return url?.origin === base && !url.pathname.startsWith("//") ? url.pathname + url.search : "/";
};

authRoutes.get("/login", (c) => loginPage(safeNext(c.req.query("next"))));

/** フォームは next へ 303。JSON {token}（scripts/muse/pair.py）は {ok:true} を返す。どちらも Cookie を付ける。 */
authRoutes.post("/login", async (c) => {
  const isForm = !c.req.header("content-type")?.includes("application/json");
  const input = (isForm
    ? Object.fromEntries(await c.req.formData().catch(() => new FormData()))
    : ((await c.req.json().catch(() => null)) ?? {})) as { token?: unknown; next?: unknown };
  const next = safeNext(input.next);

  const { success } = await c.env.LOGIN_LIMIT.limit({ key: c.req.header("CF-Connecting-IP") ?? "unknown" });
  if (!success) {
    return isForm ? loginPage(next, "試行が多すぎます。1分ほど待ってからやり直してください。", 429) : c.json({ error: "too many attempts" }, 429);
  }
  if (!(await checkOwnerToken(c.env, input.token))) {
    return isForm ? loginPage(next, "OWNER_TOKENが違います。", 401) : c.json({ error: "invalid token" }, 401);
  }
  c.header("Set-Cookie", await createSessionCookie(c.env, isSecure(c.req.raw)));
  return isForm ? c.redirect(next, 303) : c.json({ ok: true });
});

authRoutes.post("/logout", (c) => {
  c.header("Set-Cookie", clearSessionCookie(isSecure(c.req.raw)));
  return c.json({ ok: true });
});

function oauthError(e: unknown): Response {
  if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
  if (e instanceof AuthorizationError) return messagePage("接続できませんでした", e.description ?? e.code, 400);
  if (e instanceof CimdFetchError) return messagePage("接続できませんでした", "アプリの情報を確認できませんでした。", 400);
  throw e;
}

authRoutes.get("/authorize", async (c) => {
  if (!(await isOwner(c.env, c.req.raw))) {
    const u = new URL(c.req.url);
    return c.redirect(`/login?next=${encodeURIComponent(u.pathname + u.search)}`, 302);
  }
  const oauth = c.env.OAUTH_PROVIDER!;
  try {
    const request = await oauth.parseAuthRequest(c.req.raw);
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    const res = consentPage({ ...details, handle: consent.handle });
    consent.headers.forEach((v, k) => {
      if (k.toLowerCase() !== "content-type") res.headers.append(k, v);
    });
    return res;
  } catch (e) {
    return oauthError(e);
  }
});

authRoutes.post("/authorize", async (c) => {
  if (!(await isOwner(c.env, c.req.raw))) return messagePage("サインインが必要です", "接続するアプリから、もう一度やり直してください。", 401);
  const oauth = c.env.OAUTH_PROVIDER!;
  try {
    const form = await c.req.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(c.req.raw, handle);
      denied.headers.set("Location", denied.redirectTo);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const name = chosenName(form);
    if (!name) return messagePage("名前がありません", "前のページに戻って、エージェントの名前を入れてください。", 400);
    const approved = await oauth.approveConsent(c.req.raw, handle);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: OWNER,
      metadata: { name },
      scope: approved.request.scope,
      props: { name },
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    return oauthError(e);
  }
});
