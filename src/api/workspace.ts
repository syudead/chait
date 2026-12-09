// 担当: api。DO スタブ取得と RpcResult の扱い（REST と MCP で共用）。
import type { Actor, RpcResult, WorkspaceRpc, DomainErrorCode } from "../shared/contract";
import { httpStatusOf } from "../shared/contract";
import type { Env } from "../shared/env";

export function workspaceStub(env: Env, workspaceId: string): WorkspaceRpc {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName(workspaceId)) as unknown as WorkspaceRpc;
}

export function ws(env: Env, actor: Actor): WorkspaceRpc {
  return workspaceStub(env, actor.workspaceId);
}

export type ApiErrorCode = DomainErrorCode | "unauthorized" | "too_large" | "internal";

export function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

export function statusOf(code: string): number {
  if (code in httpStatusOf) return httpStatusOf[code as DomainErrorCode];
  if (code === "unauthorized") return 401;
  if (code === "too_large") return 413;
  return 500;
}

export function errorResponse(code: ApiErrorCode | string, message: string): Response {
  return Response.json(errorBody(code, message), { status: statusOf(code) });
}

/** RpcResult → Response（成功は value をそのまま JSON に）。 */
export function rpcResponse<T>(r: RpcResult<T>, status = 200): Response {
  if (r.ok) return Response.json(r.value, { status });
  return errorResponse(r.error.code, r.error.message);
}
