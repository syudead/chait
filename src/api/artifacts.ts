// 担当: api。成果物: 本文は R2 `<workspace>/<task>/<id>`、メタデータは DO（addArtifact）。
import { ulid } from "ulidx";
import type { Actor, Artifact, RpcResult, UploadArtifactInput } from "../shared/contract";
import type { Env } from "../shared/env";
import { sha256Hex } from "../auth/crypto";
import { ws } from "./workspace";

export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;

export function artifactKey(workspaceId: string, taskId: string, id: string): string {
  return `${workspaceId}/${taskId}/${id}`;
}

function decodeBase64(s: string): Uint8Array | null {
  try {
    const bin = atob(s.replace(/\s+/g, ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export async function uploadArtifact(
  env: Env,
  actor: Actor,
  input: UploadArtifactInput,
): Promise<RpcResult<Artifact> | { ok: false; error: { code: "too_large"; message: string } }> {
  const bytes = decodeBase64(input.contentBase64);
  if (!bytes) return { ok: false, error: { code: "invalid", message: "contentBase64 is not valid base64" } };
  if (bytes.length > MAX_ARTIFACT_BYTES) {
    return { ok: false, error: { code: "too_large", message: `artifact exceeds ${MAX_ARTIFACT_BYTES} bytes` } };
  }
  const id = ulid();
  const key = artifactKey(actor.workspaceId, input.taskId, id);
  const sha256 = await sha256Hex(bytes);
  await env.ARTIFACTS.put(key, bytes, {
    httpMetadata: { contentType: input.mime },
    customMetadata: { name: input.name, sha256 },
  });
  let r: RpcResult<Artifact>;
  try {
    r = await ws(env, actor).addArtifact(actor, {
      id,
      taskId: input.taskId,
      messageId: input.messageId ?? null,
      name: input.name,
      mime: input.mime,
      size: bytes.length,
      sha256,
    });
  } catch (e) {
    await env.ARTIFACTS.delete(key);
    throw e;
  }
  if (!r.ok) await env.ARTIFACTS.delete(key);
  return r;
}
