import type { WorkspaceDO } from "../do/workspace";

export interface Env {
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  OAUTH_KV: KVNamespace;
  ARTIFACTS: R2Bucket;
  ASSETS: Fetcher;
  DEFAULT_WORKSPACE: string;
  /** オーナー（人間）が閲覧UIと管理RESTに入るための合言葉。MVP限定。後でパスキーに置き換える。 */
  OWNER_TOKEN: string;
  /** セッションCookieの署名鍵 */
  SESSION_SECRET: string;
}
