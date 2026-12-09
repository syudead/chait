// 担当: core。WorkspaceRpc（src/shared/contract.ts）を実装する。
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../shared/env";

export class WorkspaceDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }
}
