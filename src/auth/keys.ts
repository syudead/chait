// 担当: api。固定APIキー: ck_<8文字prefix>_<32文字secret>。KV apikey:<sha256(全体)> → { agentId, workspaceId }。
import type { Env } from "../shared/env";
import { randomString, sha256Hex } from "./crypto";

export interface ApiKeyRecord {
  agentId: string;
  workspaceId: string;
  prefix: string;
  createdAt: string;
}

const KEY_RE = /^ck_([A-Za-z0-9]{8})_([A-Za-z0-9]{32})$/;

export function isApiKeyShape(token: string): boolean {
  return KEY_RE.test(token);
}

/** 新しいキーを発行して KV に保存し、平文を返す（平文はここでしか得られない）。 */
export async function issueApiKey(env: Env, agentId: string, workspaceId: string): Promise<{ key: string; prefix: string }> {
  const prefix = randomString(8);
  const key = `ck_${prefix}_${randomString(32)}`;
  const hash = await sha256Hex(key);
  const rec: ApiKeyRecord = { agentId, workspaceId, prefix, createdAt: new Date().toISOString() };
  await env.OAUTH_KV.put(`apikey:${hash}`, JSON.stringify(rec));
  // 失効用の逆引き（prefix → hash）
  await env.OAUTH_KV.put(`apikeyprefix:${workspaceId}:${prefix}`, JSON.stringify({ hash, agentId }));
  return { key, prefix };
}

export async function lookupApiKey(env: Env, token: string): Promise<ApiKeyRecord | null> {
  if (!isApiKeyShape(token)) return null;
  const hash = await sha256Hex(token);
  return env.OAUTH_KV.get<ApiKeyRecord>(`apikey:${hash}`, "json");
}

/** prefix で失効。agentId が一致しなければ false。 */
export async function revokeApiKey(env: Env, workspaceId: string, agentId: string, prefix: string): Promise<boolean> {
  const idx = await env.OAUTH_KV.get<{ hash: string; agentId: string }>(`apikeyprefix:${workspaceId}:${prefix}`, "json");
  if (!idx || idx.agentId !== agentId) return false;
  await env.OAUTH_KV.delete(`apikey:${idx.hash}`);
  await env.OAUTH_KV.delete(`apikeyprefix:${workspaceId}:${prefix}`);
  return true;
}
