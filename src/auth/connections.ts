import type { GrantSummary, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Connection } from "../shared/api";

export const OWNER = "owner";

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

/** 許可したエージェントの接続。新しい順。 */
export async function connections(oauth: OAuthHelpers): Promise<Connection[]> {
  const grants: GrantSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await oauth.listUserGrants(OWNER, { cursor });
    grants.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  const clients = new Map(await Promise.all([...new Set(grants.map((g) => g.clientId))].map(
    async (id) => [id, (await oauth.lookupClient(id).catch(() => null))?.clientName ?? null] as const)));
  return grants
    .flatMap((g) => (g.expiresAt ? [{ ...g, expiresAt: g.expiresAt }] : [])) // 期限がないのは、許可のあとアプリがまだトークンを受け取っていないもの
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((g) => ({
      name: String(g.metadata?.name ?? ""),
      app: clients.get(g.clientId) ?? null,
      connectedAt: iso(g.createdAt),
      expiresAt: iso(g.expiresAt),
    }));
}
