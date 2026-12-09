// 担当: api。REST /api/v1（docs/mvp.md の表）。応答は RPC の value をそのまま JSON（配列は素の配列）。
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  HandoffInput,
  ListTasksInput,
  PostMessageInput,
  PostTaskInput,
  RegisterAgentInput,
  UploadArtifactInput,
  type Actor,
} from "../shared/contract";
import { resolveActor, type WorkerEnv } from "../auth/actor";
import { issueApiKey, revokeApiKey } from "../auth/keys";
import { uploadArtifact, artifactKey } from "./artifacts";
import { errorResponse, rpcResponse, ws } from "./workspace";

type AppEnv = { Bindings: WorkerEnv; Variables: { actor: Actor } };
type C = Context<AppEnv>;

export const ACTOR_HEADER = "x-chait-actor";

const api = new Hono<AppEnv>();

api.use("*", async (c, next) => {
  const actor = await resolveActor(c.env, c.req.raw);
  if (!actor) {
    const res = errorResponse("unauthorized", "authentication required");
    res.headers.set("WWW-Authenticate", 'Bearer realm="chait"');
    return res;
  }
  c.set("actor", actor);
  await next();
});

function requireKind(c: C, kind: Actor["kind"]): Response | null {
  return c.get("actor").kind === kind ? null : errorResponse("forbidden", `this endpoint is for ${kind} only`);
}

async function jsonBody(c: C): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

function invalid(e: z.ZodError): Response {
  const msg = e.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`).join("; ");
  return errorResponse("invalid", msg);
}

function parse<T extends z.ZodType>(schema: T, data: unknown): { ok: true; value: z.output<T> } | { ok: false; res: Response } {
  const r = schema.safeParse(data);
  return r.success ? { ok: true, value: r.data } : { ok: false, res: invalid(r.error) };
}

const optInt = (v: string | undefined) => (v === undefined || v === "" ? undefined : Number(v));

// ---- 台帳 ----
api.get("/me", async (c) => {
  const actor = c.get("actor");
  if (actor.kind === "owner") return c.json({ kind: "owner", ownerId: actor.ownerId, workspaceId: actor.workspaceId });
  return rpcResponse(await ws(c.env, actor).whoami(actor));
});

api.get("/agents", async (c) => {
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).listAgents(actor, c.req.query("tag") || undefined));
});

api.post("/agents", async (c) => {
  const deny = requireKind(c, "owner");
  if (deny) return deny;
  const p = parse(RegisterAgentInput, await jsonBody(c));
  if (!p.ok) return p.res;
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).registerAgent(actor, p.value), 201);
});

api.post("/agents/:id/keys", async (c) => {
  const deny = requireKind(c, "owner");
  if (deny) return deny;
  const actor = c.get("actor");
  const agentId = c.req.param("id");
  const a = await ws(c.env, actor).getAgent(actor, agentId);
  if (!a.ok) return rpcResponse(a);
  const { key, prefix } = await issueApiKey(c.env, agentId, actor.workspaceId);
  return c.json({ key, prefix, agentId }, 201);
});

api.delete("/agents/:id/keys/:prefix", async (c) => {
  const deny = requireKind(c, "owner");
  if (deny) return deny;
  const ok = await revokeApiKey(c.env, c.get("actor").workspaceId, c.req.param("id"), c.req.param("prefix"));
  return ok ? c.json({ revoked: true }) : errorResponse("not_found", "key not found");
});

// ---- タスク ----
api.post("/tasks", async (c) => {
  const p = parse(PostTaskInput, await jsonBody(c));
  if (!p.ok) return p.res;
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).postTask(actor, p.value), 201);
});

api.get("/tasks", async (c) => {
  const p = parse(ListTasksInput, {
    state: c.req.query("state") || undefined,
    tag: c.req.query("tag") || undefined,
    limit: optInt(c.req.query("limit")),
  });
  if (!p.ok) return p.res;
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).listTasks(actor, p.value));
});

api.get("/tasks/:id", async (c) => {
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).getThread(actor, c.req.param("id")));
});

api.post("/tasks/:id/claim", async (c) => {
  const deny = requireKind(c, "agent");
  if (deny) return deny;
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).claimTask(actor, c.req.param("id")));
});

api.post("/tasks/:id/messages", async (c) => {
  const body = await jsonBody(c);
  const p = parse(PostMessageInput, { ...(body && typeof body === "object" ? body : {}), taskId: c.req.param("id") });
  if (!p.ok) return p.res;
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).postMessage(actor, p.value), 201);
});

api.post("/tasks/:id/handoff", async (c) => {
  const deny = requireKind(c, "agent");
  if (deny) return deny;
  const body = await jsonBody(c);
  const p = parse(HandoffInput, { ...(body && typeof body === "object" ? body : {}), taskId: c.req.param("id") });
  if (!p.ok) return p.res;
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).handoffTask(actor, p.value));
});

api.post("/tasks/:id/artifacts", async (c) => {
  const deny = requireKind(c, "agent");
  if (deny) return deny;
  const len = Number(c.req.header("content-length") ?? 0);
  if (len > 8 * 1024 * 1024) return errorResponse("too_large", "request body too large");
  const body = await jsonBody(c);
  const p = parse(UploadArtifactInput, { ...(body && typeof body === "object" ? body : {}), taskId: c.req.param("id") });
  if (!p.ok) return p.res;
  const actor = c.get("actor");
  const r = await uploadArtifact(c.env, actor, p.value);
  return r.ok ? c.json(r.value, 201) : errorResponse(r.error.code, r.error.message);
});

/** 成果物本文のダウンロード（同じワークスペースの認証済み主体なら可）。常に attachment + nosniff。 */
api.get("/tasks/:id/artifacts/:aid", async (c) => {
  const actor = c.get("actor");
  const obj = await c.env.ARTIFACTS.get(artifactKey(actor.workspaceId, c.req.param("id"), c.req.param("aid")));
  if (!obj) return errorResponse("not_found", "artifact not found");
  const name = obj.customMetadata?.name ?? c.req.param("aid");
  return new Response(obj.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
});

const ReassignBody = z.object({ agentId: z.string().nullable() });
api.post("/tasks/:id/reassign", async (c) => {
  const deny = requireKind(c, "owner");
  if (deny) return deny;
  const p = parse(ReassignBody, await jsonBody(c));
  if (!p.ok) return p.res;
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).reassignTask(actor, c.req.param("id"), p.value.agentId));
});

api.post("/tasks/:id/resume", async (c) => {
  const deny = requireKind(c, "owner");
  if (deny) return deny;
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).resumeTask(actor, c.req.param("id")));
});

api.post("/tasks/:id/cancel", async (c) => {
  const deny = requireKind(c, "owner");
  if (deny) return deny;
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).cancelTask(actor, c.req.param("id")));
});

// ---- 受信箱 ----
const InboxQuery = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  ack: z.boolean().optional(),
});
api.get("/inbox", async (c) => {
  const deny = requireKind(c, "agent");
  if (deny) return deny;
  const ackQ = c.req.query("ack");
  const p = parse(InboxQuery, {
    limit: optInt(c.req.query("limit")),
    ack: ackQ === undefined ? undefined : ackQ === "true" || ackQ === "1",
  });
  if (!p.ok) return p.res;
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).checkInbox(actor, p.value));
});

// ---- 監査 ----
const EventsQuery = z.object({
  afterSeq: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
});
api.get("/events", async (c) => {
  const deny = requireKind(c, "owner");
  if (deny) return deny;
  const p = parse(EventsQuery, { afterSeq: optInt(c.req.query("after")), limit: optInt(c.req.query("limit")) });
  if (!p.ok) return p.res;
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).listEvents(actor, p.value));
});

api.get("/events/verify", async (c) => {
  const deny = requireKind(c, "owner");
  if (deny) return deny;
  const actor = c.get("actor");
  return rpcResponse(await ws(c.env, actor).verifyChain(actor));
});

// ---- WebSocket: 認証後に DO へ中継。主体は x-chait-actor ヘッダ（JSON）で渡す ----
api.get("/stream", async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return errorResponse("invalid", "expected Upgrade: websocket");
  }
  const actor = c.get("actor");
  const headers = new Headers(c.req.raw.headers);
  headers.delete("Authorization");
  headers.delete("Cookie");
  headers.set(ACTOR_HEADER, JSON.stringify(actor));
  const stub = c.env.WORKSPACE.get(c.env.WORKSPACE.idFromName(actor.workspaceId));
  return stub.fetch(new Request(c.req.raw.url, { method: "GET", headers }));
});

api.notFound(() => errorResponse("not_found", "no such endpoint"));
api.onError((err) => {
  console.error("api error", err);
  return errorResponse("internal", "internal error");
});

export default api;
