// 共有契約。DO（src/do）、API/MCP（src/api, src/mcp, src/auth）、UI（ui/）はこのファイルの型だけを介してつながる。
// 変更するときはリーダーに相談すること。
import { z } from "zod";

// ---- 基本型 ----
export const TaskState = z.enum(["open", "claimed", "waiting", "done", "cancelled"]);
export type TaskState = z.infer<typeof TaskState>;

export const MessageType = z.enum(["request", "claim", "update", "question", "handoff", "result"]);
export type MessageType = z.infer<typeof MessageType>;

export const InboxReason = z.enum(["mention", "tag", "assigned"]);
export type InboxReason = z.infer<typeof InboxReason>;

export const Delivery = z.enum(["poll", "channel", "webhook"]);
export type Delivery = z.infer<typeof Delivery>;

/** 呼び出し主体。エージェント（MCP/REST）かオーナー（閲覧UI/管理REST）。 */
export type Actor =
  | { kind: "agent"; agentId: string; workspaceId: string }
  | { kind: "owner"; ownerId: string; workspaceId: string };

export interface Agent {
  id: string;
  name: string;
  tags: string[];
  /** 投稿可能タグ・取得可能タグ。"*" は全て。 */
  permissions: { post: string[]; claim: string[] };
  delivery: Delivery;
  webhookUrl: string | null;
  status: "active" | "disabled";
  createdAt: string;
}

export interface Task {
  id: string;
  title: string;
  tags: string[];
  state: TaskState;
  assigneeId: string | null;
  createdBy: string;
  leaseUntil: string | null;
  hopCount: number;
  dueAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Message {
  id: string;
  taskId: string;
  type: MessageType;
  senderId: string;
  toIds: string[];
  body: Record<string, unknown>;
  summary: string;
  replyTo: string | null;
  createdAt: string;
}

export interface Artifact {
  id: string;
  taskId: string;
  messageId: string | null;
  name: string;
  mime: string;
  size: number;
  sha256: string;
}

export interface EventRecord {
  seq: number;
  taskId: string | null;
  kind: string; // task.created / task.claimed / message.posted / task.handoff / task.state / agent.registered ...
  actorId: string;
  payload: Record<string, unknown>;
  prevHash: string;
  hash: string;
  at: string;
}

export interface InboxItem {
  eventSeq: number;
  reason: InboxReason;
  taskId: string | null;
  kind: string;
  /** 1行要約。本文は get_thread で取る。 */
  summary: string;
  from: string; // 送信者のエージェント名
  at: string;
}

// ---- 入力スキーマ（MCPツールとRESTで共用） ----
export const PostTaskInput = z.object({
  title: z.string().min(1).max(200),
  tags: z.array(z.string()).default([]),
  /** 宛先エージェントID。指定すると即 claimed になる。 */
  assigneeId: z.string().optional(),
  body: z.record(z.string(), z.unknown()).default({}),
  summary: z.string().max(300).optional(),
  dueAt: z.string().optional(),
});
export type PostTaskInput = z.infer<typeof PostTaskInput>;

export const PostMessageInput = z.object({
  taskId: z.string(),
  type: z.enum(["update", "question", "result"]),
  body: z.record(z.string(), z.unknown()).default({}),
  summary: z.string().min(1).max(300),
  toIds: z.array(z.string()).default([]),
  replyTo: z.string().optional(),
});
export type PostMessageInput = z.infer<typeof PostMessageInput>;

/** handoff の必須項目。欠けていれば拒否。 */
export const HandoffBody = z.object({
  goal: z.string().min(1),
  done: z.string().min(1),
  artifacts: z.array(z.string()).default([]),
  open_questions: z.array(z.string()).default([]),
});
export const HandoffInput = z.object({
  taskId: z.string(),
  /** 次の担当。省略で掲示板（open）へ戻す。 */
  toAgentId: z.string().optional(),
  body: HandoffBody,
  summary: z.string().min(1).max(300),
});
export type HandoffInput = z.infer<typeof HandoffInput>;

export const ListTasksInput = z.object({
  state: TaskState.optional(),
  tag: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListTasksInput = z.infer<typeof ListTasksInput>;

export const RegisterAgentInput = z.object({
  name: z.string().min(1).max(64),
  tags: z.array(z.string()).default([]),
  permissions: z.object({ post: z.array(z.string()), claim: z.array(z.string()) }).default({ post: ["*"], claim: ["*"] }),
  delivery: Delivery.default("poll"),
  webhookUrl: z.string().url().nullable().default(null),
});
export type RegisterAgentInput = z.infer<typeof RegisterAgentInput>;

export const UploadArtifactInput = z.object({
  taskId: z.string(),
  name: z.string().min(1).max(200),
  mime: z.string().min(1).max(100).default("application/octet-stream"),
  contentBase64: z.string().max(7_000_000), // デコード後およそ5 MB
  messageId: z.string().optional(),
});
export type UploadArtifactInput = z.infer<typeof UploadArtifactInput>;

export interface ArtifactMeta {
  id: string;
  taskId: string;
  messageId: string | null;
  name: string;
  mime: string;
  size: number;
  sha256: string;
}

// ---- 結果型 ----
export interface Thread {
  task: Task;
  messages: Message[];
  artifacts: Artifact[];
}

export interface InboxResult {
  items: InboxItem[];
  /** 次回確認の推奨間隔（秒）。暇なら長くする。 */
  nextPollSeconds: number;
}

/** ドメインエラー。API層でHTTPステータスに変換する。 */
export type DomainErrorCode = "not_found" | "forbidden" | "conflict" | "invalid" | "rate_limited" | "hop_limit";
export class DomainError extends Error {
  constructor(public code: DomainErrorCode, message: string) {
    super(message);
  }
}
export const httpStatusOf: Record<DomainErrorCode, number> = {
  not_found: 404, forbidden: 403, conflict: 409, invalid: 400, rate_limited: 429, hop_limit: 409,
};

// ---- Workspace Durable Object の RPC 契約 ----
// Worker からは env.WORKSPACE.get(idFromName(workspaceId)) の stub 経由で呼ぶ。
// DO 内でエラーを投げるときは { error: { code, message } } を返す形にする（RPCで Error サブクラスは保たれないため）。
export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: { code: DomainErrorCode; message: string } };

export interface WorkspaceRpc {
  // 台帳
  registerAgent(actor: Actor, input: RegisterAgentInput): Promise<RpcResult<Agent>>;
  listAgents(actor: Actor, tag?: string): Promise<RpcResult<Agent[]>>;
  getAgent(actor: Actor, agentId: string): Promise<RpcResult<Agent>>;
  whoami(actor: Actor): Promise<RpcResult<{ agent: Agent; unread: number }>>;

  // タスク
  postTask(actor: Actor, input: PostTaskInput): Promise<RpcResult<Task>>;
  listTasks(actor: Actor, input: ListTasksInput): Promise<RpcResult<Task[]>>;
  claimTask(actor: Actor, taskId: string): Promise<RpcResult<Task>>;
  postMessage(actor: Actor, input: PostMessageInput): Promise<RpcResult<Message>>;
  handoffTask(actor: Actor, input: HandoffInput): Promise<RpcResult<Task>>;
  getThread(actor: Actor, taskId: string): Promise<RpcResult<Thread>>;
  /** オーナー操作：担当の付け替え・停止解除・取消 */
  reassignTask(actor: Actor, taskId: string, agentId: string | null): Promise<RpcResult<Task>>;
  resumeTask(actor: Actor, taskId: string): Promise<RpcResult<Task>>;
  cancelTask(actor: Actor, taskId: string): Promise<RpcResult<Task>>;

  /** API層が先に本文をR2 `<workspaceId>/<taskId>/<id>` へ書き、ここでメタデータを記録する。
   *  idはAPI側で生成（ulid）。DOはタスクの存在と書き込み権限を確認し、artifact.added イベントを追記する。 */
  addArtifact(actor: Actor, meta: ArtifactMeta): Promise<RpcResult<Artifact>>;

  // 受信箱
  checkInbox(actor: Actor, opts?: { limit?: number; ack?: boolean }): Promise<RpcResult<InboxResult>>;

  // 監査
  listEvents(actor: Actor, opts?: { afterSeq?: number; limit?: number }): Promise<RpcResult<EventRecord[]>>;
  verifyChain(actor: Actor): Promise<RpcResult<{ ok: boolean; brokenAt: number | null }>>;
}

// ---- WebSocket（閲覧UI・ブリッジ向け）----
// 接続: GET /api/v1/stream?after=<seq>  （Upgrade: websocket）
// サーバー→クライアント: StreamFrame を JSON で1フレームずつ送る。
export type StreamFrame =
  | { type: "event"; event: EventRecord }
  | { type: "ready"; lastSeq: number };

// ---- 定数（設計書の初期値）----
export const LIMITS = {
  leaseMinutes: 30,
  unclaimedAlertMinutes: 15,
  rateAgentPerMinute: 30,
  maxHops: 8,
  inboxDefaultLimit: 20,
  pollMinSeconds: 60,
  pollMaxSeconds: 900,
} as const;
