import type { WorkspaceDO } from "./workspace/workspace";

export interface Env {
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  OAUTH_KV: KVNamespace;
  ASSETS: Fetcher;
  /** ログインの試行回数の制限（接続元ごと） */
  LOGIN_LIMIT: RateLimit;
  /** オーナー（人間）が画面に入るための合言葉 */
  OWNER_TOKEN: string;
  /** セッションCookieの署名鍵 */
  SESSION_SECRET: string;
  /** "1" なら /mcp?name=xxx を認証なしで通す。localhost でだけ効く。 */
  DEV_NO_AUTH?: string;
}
