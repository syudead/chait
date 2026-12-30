// オーナーのセッションCookie（HMAC署名、ステートレス）。
import type { Env } from "../shared/env";
import { hmacHex, safeEqual } from "./crypto";

const SESSION_COOKIE = "chait_session";
const SESSION_TTL_SECONDS = 7 * 24 * 3600;

export async function createSessionCookie(env: Env, secure: boolean): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const payload = `owner.${exp}`;
  const sig = await hmacHex(env.SESSION_SECRET, payload);
  return `${SESSION_COOKIE}=${payload}.${sig}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${secure ? "; Secure" : ""}`;
}

export function clearSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** 有効なオーナーのセッションか。 */
export async function isOwner(env: Env, request: Request): Promise<boolean> {
  if (!env.SESSION_SECRET) return false;
  const v = readCookie(request, SESSION_COOKIE);
  if (!v) return false;
  const parts = v.split(".");
  if (parts.length !== 3) return false;
  const [who, expStr, sig] = parts as [string, string, string];
  if (who !== "owner") return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  const expected = await hmacHex(env.SESSION_SECRET, `${who}.${expStr}`);
  return safeEqual(sig, expected);
}

export async function checkOwnerToken(env: Env, token: unknown): Promise<boolean> {
  if (typeof token !== "string" || !token || !env.OWNER_TOKEN) return false;
  return safeEqual(token, env.OWNER_TOKEN);
}
