// 担当: core。WorkspaceRpc（src/shared/contract.ts）を実装する。
// 1ワークスペース = 1 DO（SQLite）。状態変更はすべて transactionSync 内で events に追記する。
import { DurableObject } from "cloudflare:workers";
import { monotonicFactory } from "ulidx";
import { ZodError } from "zod";
import type { Env } from "../shared/env";
import {
  DomainError,
  HandoffInput,
  LIMITS,
  ListTasksInput,
  PostMessageInput,
  PostTaskInput,
  RegisterAgentInput,
  type Actor,
  type Agent,
  type Artifact,
  type ArtifactMeta,
  type EventRecord,
  type InboxItem,
  type InboxReason,
  type InboxResult,
  type Message,
  type RpcResult,
  type StreamFrame,
  type Task,
  type Thread,
  type WorkspaceRpc,
} from "../shared/contract";
import { sha256Hex } from "./sha256";

const ulid = monotonicFactory();
export const GENESIS_HASH = "0".repeat(64);
const LEASE_MS = LIMITS.leaseMinutes * 60_000;
const WS_REPLAY_LIMIT = 500;

type AgentRow = {
  id: string; name: string; tags: string; permissions: string; delivery: string;
  webhook_url: string | null; status: string; created_at: string;
};
type TaskRow = {
  id: string; title: string; tags: string; state: string; assignee_id: string | null; created_by: string;
  lease_until: number | null; hop_count: number; due_at: string | null; created_at: string; updated_at: string;
};
type MessageRow = {
  id: string; task_id: string; type: string; sender_id: string; to_ids: string; body: string;
  summary: string; reply_to: string | null; created_at: string;
};
type ArtifactRow = {
  id: string; task_id: string; message_id: string | null; name: string; mime: string; size: number; sha256: string;
};
type EventRow = {
  seq: number; task_id: string | null; kind: string; actor_id: string; payload: string;
  prev_hash: string; hash: string; at: string;
};
type InboxRow = {
  event_seq: number; reason: string; task_id: string | null; kind: string; summary: string;
  from_name: string; at: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, tags TEXT NOT NULL, permissions TEXT NOT NULL,
  delivery TEXT NOT NULL, webhook_url TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, tags TEXT NOT NULL, state TEXT NOT NULL,
  assignee_id TEXT, created_by TEXT NOT NULL, lease_until INTEGER, hop_count INTEGER NOT NULL DEFAULT 0,
  due_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state, updated_at);
CREATE INDEX IF NOT EXISTS tasks_lease ON tasks(state, lease_until);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, type TEXT NOT NULL, sender_id TEXT NOT NULL,
  to_ids TEXT NOT NULL, body TEXT NOT NULL, summary TEXT NOT NULL, reply_to TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_task ON messages(task_id, id);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, message_id TEXT, name TEXT NOT NULL, mime TEXT NOT NULL,
  size INTEGER NOT NULL, sha256 TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS artifacts_task ON artifacts(task_id);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, kind TEXT NOT NULL, actor_id TEXT NOT NULL,
  payload TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, event_seq INTEGER NOT NULL,
  reason TEXT NOT NULL, task_id TEXT, kind TEXT NOT NULL, summary TEXT NOT NULL, from_name TEXT NOT NULL,
  at TEXT NOT NULL, at_ms INTEGER NOT NULL, acked_at TEXT,
  UNIQUE(agent_id, event_seq)
);
CREATE INDEX IF NOT EXISTS inbox_unread ON inbox(agent_id, acked_at, id);
CREATE TABLE IF NOT EXISTS rate (
  agent_id TEXT NOT NULL, minute INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(agent_id, minute)
);
`;

const parseJson = <T>(s: string): T => JSON.parse(s) as T;
const fail = (code: DomainError["code"], message: string): never => {
  throw new DomainError(code, message);
};
const oneLine = (s: string, max = 200) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};
/** 権限リストがタグを許すか（"*" は全部） */
const allows = (list: string[], tag: string) => list.includes("*") || list.includes(tag);

/** events のハッシュ対象文字列。payload はDBに保存したJSON文字列をそのまま埋め込み、再計算でも同じになるようにする。 */
export function eventHashInput(e: Omit<EventRow, "hash">): string {
  const head = JSON.stringify({ seq: e.seq, taskId: e.task_id, kind: e.kind, actorId: e.actor_id });
  const tail = JSON.stringify({ prevHash: e.prev_hash, at: e.at });
  return `${e.prev_hash}${head.slice(0, -1)},"payload":${e.payload},${tail.slice(1)}`;
}

/** 呼び出し者の解決結果 */
type Caller = { id: string; name: string; owner: boolean; agent: Agent | null };

export class WorkspaceDO extends DurableObject<Env> implements WorkspaceRpc {
  private sql: SqlStorage;
  /** コミット後に WebSocket へ流すイベント */
  private pending: EventRecord[] = [];
  private alarmDirty = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(SCHEMA);
    });
  }

  // ================= 共通 =================

  /** DomainError / ZodError を RpcResult に変換。コミット後に配信とアラーム再設定。 */
  private async run<T>(fn: () => T): Promise<RpcResult<T>> {
    this.pending = [];
    this.alarmDirty = false;
    let result: RpcResult<T>;
    try {
      result = { ok: true, value: fn() };
    } catch (e) {
      if (e instanceof DomainError) result = { ok: false, error: { code: e.code, message: e.message } };
      else if (e instanceof ZodError) result = { ok: false, error: { code: "invalid", message: e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") } };
      else throw e;
    }
    // 失敗しても hop_limit のように記録済みのイベントはある
    const sent = this.pending;
    this.pending = [];
    this.broadcast(sent);
    if (this.alarmDirty) await this.armAlarm();
    return result;
  }

  private tx<T>(fn: () => T): T {
    return this.ctx.storage.transactionSync(fn);
  }

  private now() {
    const ms = Date.now();
    return { ms, iso: new Date(ms).toISOString() };
  }

  private caller(actor: Actor): Caller {
    if (actor.kind === "owner") return { id: actor.ownerId || "owner", name: "owner", owner: true, agent: null };
    const agent = this.findAgent(actor.agentId);
    if (!agent || agent.status !== "active") fail("forbidden", "agent is not registered or disabled");
    return { id: agent!.id, name: agent!.name, owner: false, agent };
  }

  private requireOwner(c: Caller) {
    if (!c.owner) fail("forbidden", "owner only");
  }

  private requireAgent(c: Caller): Agent {
    if (!c.agent) fail("invalid", "this operation needs an agent identity");
    return c.agent!;
  }

  /** エージェントの書き込み操作のレート制限（1分窓） */
  private rateLimit(c: Caller) {
    if (c.owner) return;
    const minute = Math.floor(Date.now() / 60_000);
    const row = this.sql
      .exec<{ count: number }>(
        `INSERT INTO rate(agent_id, minute, count) VALUES (?, ?, 1)
         ON CONFLICT(agent_id, minute) DO UPDATE SET count = count + 1 RETURNING count`,
        c.id, minute,
      )
      .one();
    if (row.count === 1) this.sql.exec(`DELETE FROM rate WHERE agent_id = ? AND minute < ?`, c.id, minute);
    if (row.count > LIMITS.rateAgentPerMinute) fail("rate_limited", `more than ${LIMITS.rateAgentPerMinute} writes per minute`);
  }

  private findAgent(id: string): Agent | null {
    const r = this.sql.exec<AgentRow>(`SELECT * FROM agents WHERE id = ?`, id).toArray()[0];
    return r ? toAgent(r) : null;
  }

  private activeAgent(id: string): Agent {
    const a = this.findAgent(id);
    if (!a) fail("not_found", `agent ${id} not found`);
    if (a!.status !== "active") fail("invalid", `agent ${id} is disabled`);
    return a!;
  }

  private taskRow(id: string): TaskRow {
    const r = this.sql.exec<TaskRow>(`SELECT * FROM tasks WHERE id = ?`, id).toArray()[0];
    if (!r) fail("not_found", `task ${id} not found`);
    return r!;
  }

  private nameOf(id: string): string {
    if (id === "owner") return "owner";
    const r = this.sql.exec<{ name: string }>(`SELECT name FROM agents WHERE id = ?`, id).toArray()[0];
    return r?.name ?? id;
  }

  /** イベント追記（ハッシュ連鎖）。必ず tx 内で呼ぶ。 */
  private appendEvent(taskId: string | null, kind: string, actorId: string, payload: Record<string, unknown>): EventRecord {
    const last = this.sql.exec<{ seq: number; hash: string }>(`SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1`).toArray()[0];
    const row: Omit<EventRow, "hash"> = {
      seq: (last?.seq ?? 0) + 1,
      task_id: taskId,
      kind,
      actor_id: actorId,
      payload: JSON.stringify(payload),
      prev_hash: last?.hash ?? GENESIS_HASH,
      at: this.now().iso,
    };
    const hash = sha256Hex(eventHashInput(row));
    this.sql.exec(
      `INSERT INTO events(seq, task_id, kind, actor_id, payload, prev_hash, hash, at) VALUES (?,?,?,?,?,?,?,?)`,
      row.seq, row.task_id, row.kind, row.actor_id, row.payload, row.prev_hash, hash, row.at,
    );
    const ev = toEvent({ ...row, hash });
    this.pending.push(ev);
    return ev;
  }

  private addInbox(agentIds: Iterable<string>, ev: EventRecord, reason: InboxReason, summary: string, fromName: string, exclude: Set<string>) {
    const ms = Date.parse(ev.at);
    for (const id of agentIds) {
      if (exclude.has(id)) continue;
      exclude.add(id); // 1イベントにつき1エージェント1行
      this.sql.exec(
        `INSERT OR IGNORE INTO inbox(agent_id, event_seq, reason, task_id, kind, summary, from_name, at, at_ms)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        id, ev.seq, reason, ev.taskId, ev.kind, oneLine(summary), fromName, ev.at, ms,
      );
    }
  }

  /** タグ一致かつ claim 権限のある有効エージェント */
  private tagMatches(tags: string[]): string[] {
    if (tags.length === 0) return [];
    const rows = this.sql.exec<AgentRow>(`SELECT * FROM agents WHERE status = 'active'`).toArray();
    return rows
      .map(toAgent)
      .filter((a) => tags.some((t) => a.tags.includes(t) && allows(a.permissions.claim, t)))
      .map((a) => a.id);
  }

  private canClaim(agent: Agent, tags: string[]) {
    if (agent.permissions.claim.includes("*") || tags.length === 0) return true;
    return tags.some((t) => agent.permissions.claim.includes(t));
  }

  private insertMessage(m: Omit<Message, "id" | "createdAt">): Message {
    const msg: Message = { ...m, id: ulid(), createdAt: this.now().iso };
    this.sql.exec(
      `INSERT INTO messages(id, task_id, type, sender_id, to_ids, body, summary, reply_to, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      msg.id, msg.taskId, msg.type, msg.senderId, JSON.stringify(msg.toIds), JSON.stringify(msg.body), msg.summary, msg.replyTo, msg.createdAt,
    );
    return msg;
  }

  private setTask(id: string, fields: Partial<Pick<TaskRow, "state" | "assignee_id" | "lease_until" | "hop_count">>): Task {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    const sets = keys.map((k) => `${k} = ?`).concat("updated_at = ?").join(", ");
    const row = this.sql
      .exec<TaskRow>(`UPDATE tasks SET ${sets} WHERE id = ? RETURNING *`, ...keys.map((k) => fields[k] ?? null), this.now().iso, id)
      .one();
    if ("lease_until" in fields || "state" in fields) this.alarmDirty = true;
    return toTask(row);
  }

  private broadcast(events: EventRecord[]) {
    if (events.length === 0) return;
    const sockets = this.ctx.getWebSockets();
    for (const ev of events) {
      const frame = JSON.stringify({ type: "event", event: ev } satisfies StreamFrame);
      for (const ws of sockets) {
        try { ws.send(frame); } catch { /* 切断済み */ }
      }
    }
  }

  /** 最も早い lease_until にアラームを合わせる */
  async armAlarm() {
    const r = this.sql
      .exec<{ m: number | null }>(`SELECT MIN(lease_until) AS m FROM tasks WHERE state = 'claimed' AND lease_until IS NOT NULL`)
      .one();
    if (r.m == null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(r.m);
  }

  // ================= 台帳 =================

  async registerAgent(actor: Actor, input: RegisterAgentInput) {
    return this.run(() => {
      const c = this.caller(actor);
      this.requireOwner(c);
      const inp = RegisterAgentInput.parse(input);
      const dup = this.sql.exec(`SELECT id FROM agents WHERE name = ?`, inp.name).toArray()[0];
      if (dup) fail("conflict", `agent name ${inp.name} already exists`);
      const agent: Agent = {
        id: ulid(), name: inp.name, tags: inp.tags, permissions: inp.permissions, delivery: inp.delivery,
        webhookUrl: inp.webhookUrl, status: "active", createdAt: this.now().iso,
      };
      return this.tx(() => {
        this.sql.exec(
          `INSERT INTO agents(id, name, tags, permissions, delivery, webhook_url, status, created_at) VALUES (?,?,?,?,?,?,?,?)`,
          agent.id, agent.name, JSON.stringify(agent.tags), JSON.stringify(agent.permissions), agent.delivery,
          agent.webhookUrl, agent.status, agent.createdAt,
        );
        this.appendEvent(null, "agent.registered", c.id, { agent });
        return agent;
      });
    });
  }

  async listAgents(actor: Actor, tag?: string) {
    return this.run(() => {
      this.caller(actor);
      const rows = tag
        ? this.sql.exec<AgentRow>(`SELECT * FROM agents WHERE EXISTS (SELECT 1 FROM json_each(agents.tags) WHERE value = ?) ORDER BY name`, tag).toArray()
        : this.sql.exec<AgentRow>(`SELECT * FROM agents ORDER BY name`).toArray();
      return rows.map(toAgent);
    });
  }

  async getAgent(actor: Actor, agentId: string) {
    return this.run(() => {
      this.caller(actor);
      const a = this.findAgent(agentId);
      if (!a) fail("not_found", `agent ${agentId} not found`);
      return a!;
    });
  }

  async whoami(actor: Actor) {
    return this.run(() => {
      const agent = this.requireAgent(this.caller(actor));
      const { n } = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM inbox WHERE agent_id = ? AND acked_at IS NULL`, agent.id).one();
      return { agent, unread: n };
    });
  }

  // ================= タスク =================

  async postTask(actor: Actor, input: PostTaskInput) {
    return this.run(() => {
      const c = this.caller(actor);
      const inp = PostTaskInput.parse(input);
      if (c.agent) {
        const bad = inp.tags.find((t) => !allows(c.agent!.permissions.post, t));
        if (bad) fail("forbidden", `not allowed to post tag ${bad}`);
      }
      this.rateLimit(c);
      const assignee = inp.assigneeId ? this.activeAgent(inp.assigneeId) : null;
      const { ms, iso } = this.now();
      return this.tx(() => {
        const id = ulid();
        const lease = assignee ? ms + LEASE_MS : null;
        this.sql.exec(
          `INSERT INTO tasks(id, title, tags, state, assignee_id, created_by, lease_until, hop_count, due_at, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,0,?,?,?)`,
          id, inp.title, JSON.stringify(inp.tags), assignee ? "claimed" : "open", assignee?.id ?? null, c.id, lease,
          inp.dueAt ?? null, iso, iso,
        );
        if (assignee) this.alarmDirty = true;
        const summary = inp.summary ?? inp.title;
        const msg = this.insertMessage({
          taskId: id, type: "request", senderId: c.id, toIds: assignee ? [assignee.id] : [], body: inp.body, summary, replyTo: null,
        });
        const task = toTask(this.taskRow(id));
        const ev = this.appendEvent(id, "task.created", c.id, { task, messageId: msg.id, summary });
        const line = `${inp.title}${summary !== inp.title ? " — " + summary : ""}`;
        const ex = new Set([c.id]);
        if (assignee) this.addInbox([assignee.id], ev, "assigned", line, c.name, ex);
        else this.addInbox(this.tagMatches(inp.tags), ev, "tag", line, c.name, ex);
        return task;
      });
    });
  }

  async listTasks(actor: Actor, input: ListTasksInput) {
    return this.run(() => {
      this.caller(actor);
      const inp = ListTasksInput.parse(input ?? {});
      const where: string[] = [];
      const args: (string | number)[] = [];
      if (inp.state) { where.push(`state = ?`); args.push(inp.state); }
      if (inp.tag) { where.push(`EXISTS (SELECT 1 FROM json_each(tasks.tags) WHERE value = ?)`); args.push(inp.tag); }
      const sql = `SELECT * FROM tasks ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC, id DESC LIMIT ?`;
      return this.sql.exec<TaskRow>(sql, ...args, inp.limit).toArray().map(toTask);
    });
  }

  async claimTask(actor: Actor, taskId: string) {
    return this.run(() => {
      const c = this.caller(actor);
      const agent = this.requireAgent(c);
      const t = this.taskRow(taskId);
      if (!this.canClaim(agent, parseJson<string[]>(t.tags))) fail("forbidden", "claim permission does not cover this task's tags");
      this.rateLimit(c);
      const { ms } = this.now();
      return this.tx(() => {
        const rows = this.sql
          .exec<TaskRow>(
            `UPDATE tasks SET assignee_id = ?, state = 'claimed', lease_until = ?, updated_at = ? WHERE id = ? AND state = 'open' RETURNING *`,
            agent.id, ms + LEASE_MS, this.now().iso, taskId,
          )
          .toArray();
        if (rows.length === 0) fail("conflict", `task ${taskId} is not open (state=${t.state})`);
        this.alarmDirty = true;
        const task = toTask(rows[0]);
        const msg = this.insertMessage({
          taskId, type: "claim", senderId: agent.id, toIds: [], body: {}, summary: `claimed by ${agent.name}`, replyTo: null,
        });
        this.appendEvent(taskId, "task.claimed", agent.id, { assigneeId: agent.id, messageId: msg.id, leaseUntil: task.leaseUntil });
        return task;
      });
    });
  }

  async postMessage(actor: Actor, input: PostMessageInput) {
    return this.run(() => {
      const c = this.caller(actor);
      const inp = PostMessageInput.parse(input);
      const t = this.taskRow(inp.taskId);
      if (t.state === "done" || t.state === "cancelled") fail("conflict", `task is ${t.state}`);
      const isAssignee = t.assignee_id === c.id;
      if (!c.owner && inp.type === "result" && !isAssignee) fail("forbidden", "only the assignee may post a result");
      const toIds = [...new Set(inp.toIds)];
      for (const id of toIds) if (id !== "owner") this.activeAgent(id);
      let replyType: string | null = null;
      if (inp.replyTo) {
        const r = this.sql.exec<{ type: string }>(`SELECT type FROM messages WHERE id = ? AND task_id = ?`, inp.replyTo, inp.taskId).toArray()[0];
        if (!r) fail("invalid", `replyTo ${inp.replyTo} is not a message of this task`);
        replyType = r!.type;
      }
      this.rateLimit(c);
      const { ms } = this.now();
      return this.tx(() => {
        const msg = this.insertMessage({
          taskId: inp.taskId, type: inp.type, senderId: c.id, toIds, body: inp.body, summary: inp.summary, replyTo: inp.replyTo ?? null,
        });
        const ev = this.appendEvent(inp.taskId, "message.posted", c.id, { messageId: msg.id, type: inp.type, summary: inp.summary, toIds });

        // 状態遷移
        let next: TaskRow["state"] | null = null;
        if (inp.type === "result") {
          this.setTask(t.id, { state: "done", lease_until: null });
          next = "done";
        } else if (inp.type === "question" && isAssignee && t.state === "claimed") {
          this.setTask(t.id, { state: "waiting", lease_until: null });
          next = "waiting";
        } else if (inp.type === "update" && isAssignee && t.state === "claimed") {
          this.setTask(t.id, { lease_until: ms + LEASE_MS }); // リース延長
        } else if (inp.type === "update" && !isAssignee && t.state === "waiting" && t.assignee_id && replyType === "question") {
          // 質問への回答で再開
          this.setTask(t.id, { state: "claimed", lease_until: ms + LEASE_MS });
          next = "claimed";
        } else {
          this.sql.exec(`UPDATE tasks SET updated_at = ? WHERE id = ?`, this.now().iso, t.id);
        }
        if (next) this.appendEvent(t.id, "task.state", c.id, { from: t.state, to: next, messageId: msg.id });

        // 受信箱
        const line = `[${inp.type}] ${t.title}: ${inp.summary}`;
        const ex = new Set([c.id]);
        this.addInbox(toIds.filter((id) => id !== "owner"), ev, "mention", line, c.name, ex);
        if (t.assignee_id && (t.state === "claimed" || t.state === "waiting")) this.addInbox([t.assignee_id], ev, "assigned", line, c.name, ex);
        // 結果は依頼者（エージェントなら）にも届ける
        if (inp.type === "result" && t.created_by !== "owner") this.addInbox([t.created_by], ev, "mention", line, c.name, ex);
        return msg;
      });
    });
  }

  async handoffTask(actor: Actor, input: HandoffInput) {
    return this.run(() => {
      const c = this.caller(actor);
      const inp = HandoffInput.parse(input);
      const t = this.taskRow(inp.taskId);
      if (t.state === "done" || t.state === "cancelled") fail("conflict", `task is ${t.state}`);
      if (!c.owner && t.assignee_id !== c.id) fail("forbidden", "only the assignee may hand off");
      const to = inp.toAgentId ? this.activeAgent(inp.toAgentId) : null;
      this.rateLimit(c);
      const { ms } = this.now();
      const hops = t.hop_count + 1;
      const r = this.tx(() => {
        const msg = this.insertMessage({
          taskId: t.id, type: "handoff", senderId: c.id, toIds: to ? [to.id] : [], body: inp.body, summary: inp.summary, replyTo: null,
        });
        if (hops > LIMITS.maxHops) {
          const task = this.setTask(t.id, { state: "waiting", lease_until: null, hop_count: hops });
          this.appendEvent(t.id, "task.hop_limit", c.id, { messageId: msg.id, hopCount: hops, toAgentId: to?.id ?? null, from: t.state, to: "waiting" });
          return { task, hopLimit: true };
        }
        const task = to
          ? this.setTask(t.id, { state: "claimed", assignee_id: to.id, lease_until: ms + LEASE_MS, hop_count: hops })
          : this.setTask(t.id, { state: "open", assignee_id: null, lease_until: null, hop_count: hops });
        const ev = this.appendEvent(t.id, "task.handoff", c.id, {
          messageId: msg.id, fromAgentId: t.assignee_id, toAgentId: to?.id ?? null, hopCount: hops, summary: inp.summary,
        });
        const line = `[handoff] ${t.title}: ${inp.summary}`;
        if (to) this.addInbox([to.id], ev, "assigned", line, c.name, new Set());
        else this.addInbox(this.tagMatches(task.tags), ev, "tag", line, c.name, new Set([c.id]));
        return { task, hopLimit: false };
      });
      if (r.hopLimit) fail("hop_limit", `hop limit ${LIMITS.maxHops} exceeded; task is waiting for the owner`);
      return r.task;
    });
  }

  async getThread(actor: Actor, taskId: string) {
    return this.run((): Thread => {
      this.caller(actor);
      const task = toTask(this.taskRow(taskId));
      const messages = this.sql.exec<MessageRow>(`SELECT * FROM messages WHERE task_id = ? ORDER BY id`, taskId).toArray().map(toMessage);
      const artifacts = this.sql
        .exec<ArtifactRow>(`SELECT id, task_id, message_id, name, mime, size, sha256 FROM artifacts WHERE task_id = ? ORDER BY id`, taskId)
        .toArray()
        .map(toArtifact);
      return { task, messages, artifacts };
    });
  }

  async reassignTask(actor: Actor, taskId: string, agentId: string | null) {
    return this.run(() => {
      const c = this.caller(actor);
      this.requireOwner(c);
      const t = this.taskRow(taskId);
      if (t.state === "done" || t.state === "cancelled") fail("conflict", `task is ${t.state}`);
      const to = agentId ? this.activeAgent(agentId) : null;
      const { ms } = this.now();
      return this.tx(() => {
        const task = to
          ? this.setTask(taskId, { state: "claimed", assignee_id: to.id, lease_until: ms + LEASE_MS })
          : this.setTask(taskId, { state: "open", assignee_id: null, lease_until: null });
        const ev = this.appendEvent(taskId, "task.reassigned", c.id, { fromAgentId: t.assignee_id, toAgentId: to?.id ?? null, from: t.state, to: task.state });
        const line = `[reassigned] ${t.title}`;
        if (to) this.addInbox([to.id], ev, "assigned", line, c.name, new Set());
        else this.addInbox(this.tagMatches(task.tags), ev, "tag", line, c.name, new Set());
        return task;
      });
    });
  }

  async resumeTask(actor: Actor, taskId: string) {
    return this.run(() => {
      const c = this.caller(actor);
      this.requireOwner(c);
      const t = this.taskRow(taskId);
      if (t.state !== "waiting") fail("conflict", `task is ${t.state}, not waiting`);
      const { ms } = this.now();
      return this.tx(() => {
        // オーナーが再開を承認したので hop 数はリセット
        const task = t.assignee_id
          ? this.setTask(taskId, { state: "claimed", lease_until: ms + LEASE_MS, hop_count: 0 })
          : this.setTask(taskId, { state: "open", lease_until: null, hop_count: 0 });
        const ev = this.appendEvent(taskId, "task.state", c.id, { from: "waiting", to: task.state, resumed: true });
        const line = `[resumed] ${t.title}`;
        if (t.assignee_id) this.addInbox([t.assignee_id], ev, "assigned", line, c.name, new Set());
        else this.addInbox(this.tagMatches(task.tags), ev, "tag", line, c.name, new Set());
        return task;
      });
    });
  }

  async cancelTask(actor: Actor, taskId: string) {
    return this.run(() => {
      const c = this.caller(actor);
      this.requireOwner(c);
      const t = this.taskRow(taskId);
      if (t.state === "done" || t.state === "cancelled") fail("conflict", `task is ${t.state}`);
      return this.tx(() => {
        const task = this.setTask(taskId, { state: "cancelled", lease_until: null });
        const ev = this.appendEvent(taskId, "task.state", c.id, { from: t.state, to: "cancelled" });
        if (t.assignee_id) this.addInbox([t.assignee_id], ev, "assigned", `[cancelled] ${t.title}`, c.name, new Set());
        return task;
      });
    });
  }

  async addArtifact(actor: Actor, meta: ArtifactMeta) {
    return this.run((): Artifact => {
      const c = this.caller(actor);
      const t = this.taskRow(meta.taskId);
      if (!c.owner && t.assignee_id !== c.id && t.created_by !== c.id) fail("forbidden", "only the assignee or the task creator may add artifacts");
      if (!meta.id || !meta.name || !meta.sha256 || !(meta.size >= 0)) fail("invalid", "artifact meta is incomplete");
      if (meta.messageId) {
        const m = this.sql.exec(`SELECT id FROM messages WHERE id = ? AND task_id = ?`, meta.messageId, meta.taskId).toArray()[0];
        if (!m) fail("invalid", `message ${meta.messageId} is not part of this task`);
      }
      this.rateLimit(c);
      const art: Artifact = {
        id: meta.id, taskId: meta.taskId, messageId: meta.messageId ?? null, name: meta.name, mime: meta.mime, size: meta.size, sha256: meta.sha256,
      };
      return this.tx(() => {
        const exists = this.sql.exec(`SELECT id FROM artifacts WHERE id = ?`, art.id).toArray()[0];
        if (exists) fail("conflict", `artifact ${art.id} already exists`);
        this.sql.exec(
          `INSERT INTO artifacts(id, task_id, message_id, name, mime, size, sha256, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
          art.id, art.taskId, art.messageId, art.name, art.mime, art.size, art.sha256, c.id, this.now().iso,
        );
        this.sql.exec(`UPDATE tasks SET updated_at = ? WHERE id = ?`, this.now().iso, t.id);
        const ev = this.appendEvent(t.id, "artifact.added", c.id, { artifact: art });
        const line = `[artifact] ${t.title}: ${art.name}`;
        const ex = new Set([c.id]);
        if (t.assignee_id) this.addInbox([t.assignee_id], ev, "assigned", line, c.name, ex);
        return art;
      });
    });
  }

  // ================= 受信箱 =================

  async checkInbox(actor: Actor, opts?: { limit?: number; ack?: boolean }) {
    return this.run((): InboxResult => {
      const agent = this.requireAgent(this.caller(actor));
      const limit = Math.min(Math.max(Math.floor(opts?.limit ?? LIMITS.inboxDefaultLimit), 1), 100);
      const ack = opts?.ack ?? true;
      const rows = this.sql
        .exec<InboxRow & { id: number }>(
          `SELECT id, event_seq, reason, task_id, kind, summary, from_name, at FROM inbox
           WHERE agent_id = ? AND acked_at IS NULL ORDER BY id LIMIT ?`,
          agent.id, limit,
        )
        .toArray();
      if (ack && rows.length > 0) {
        const { iso } = this.now();
        this.tx(() => {
          for (const r of rows) this.sql.exec(`UPDATE inbox SET acked_at = ? WHERE id = ?`, iso, r.id);
        });
      }
      const items: InboxItem[] = rows.map((r) => ({
        eventSeq: r.event_seq, reason: r.reason as InboxReason, taskId: r.task_id, kind: r.kind, summary: r.summary, from: r.from_name, at: r.at,
      }));
      return { items, nextPollSeconds: this.nextPoll(agent, items.length > 0) };
    });
  }

  /** 項目があれば最短。なければ最後の項目からの経過時間の半分（最短〜最長で丸める）。 */
  private nextPoll(agent: Agent, had: boolean): number {
    if (had) return LIMITS.pollMinSeconds;
    const r = this.sql.exec<{ m: number | null }>(`SELECT MAX(at_ms) AS m FROM inbox WHERE agent_id = ?`, agent.id).one();
    const lastMs = r.m ?? Date.parse(agent.createdAt);
    const idleSec = Math.max(0, (Date.now() - lastMs) / 1000);
    return Math.round(Math.min(LIMITS.pollMaxSeconds, Math.max(LIMITS.pollMinSeconds, idleSec / 2)));
  }

  // ================= 監査 =================

  async listEvents(actor: Actor, opts?: { afterSeq?: number; limit?: number }) {
    return this.run(() => {
      this.requireOwner(this.caller(actor));
      const limit = Math.min(Math.max(Math.floor(opts?.limit ?? 100), 1), 1000);
      return this.readEvents(opts?.afterSeq ?? 0, limit);
    });
  }

  private readEvents(afterSeq: number, limit: number): EventRecord[] {
    return this.sql.exec<EventRow>(`SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?`, afterSeq, limit).toArray().map(toEvent);
  }

  async verifyChain(actor: Actor) {
    return this.run(() => {
      this.requireOwner(this.caller(actor));
      let prev = GENESIS_HASH;
      for (const r of this.sql.exec<EventRow>(`SELECT * FROM events ORDER BY seq`)) {
        if (r.prev_hash !== prev || sha256Hex(eventHashInput(r)) !== r.hash) return { ok: false, brokenAt: r.seq };
        prev = r.hash;
      }
      return { ok: true, brokenAt: null };
    });
  }

  // ================= リース（アラーム） =================

  async alarm() {
    this.pending = [];
    this.alarmDirty = false;
    const { ms } = this.now();
    const expired = this.sql
      .exec<TaskRow>(`SELECT * FROM tasks WHERE state = 'claimed' AND lease_until IS NOT NULL AND lease_until <= ?`, ms)
      .toArray();
    for (const t of expired) {
      this.tx(() => {
        const task = this.setTask(t.id, { state: "open", assignee_id: null, lease_until: null });
        const ev = this.appendEvent(t.id, "task.lease_expired", "system", { fromAgentId: t.assignee_id, from: "claimed", to: "open" });
        const ex = new Set<string>(t.assignee_id ? [t.assignee_id] : []);
        this.addInbox(this.tagMatches(task.tags), ev, "tag", `[lease expired] ${t.title}`, "system", ex);
      });
    }
    const sent = this.pending;
    this.pending = [];
    this.broadcast(sent);
    await this.armAlarm();
  }

  // ================= WebSocket =================

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket upgrade", { status: 426 });
    }
    const after = Number(new URL(request.url).searchParams.get("after") ?? "0") || 0;
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    for (const ev of this.readEvents(after, WS_REPLAY_LIMIT)) {
      server.send(JSON.stringify({ type: "event", event: ev } satisfies StreamFrame));
    }
    const { s } = this.sql.exec<{ s: number | null }>(`SELECT MAX(seq) AS s FROM events`).one() as { s: number | null };
    server.send(JSON.stringify({ type: "ready", lastSeq: s ?? 0 } satisfies StreamFrame));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    // クライアント→サーバーは ping のみ想定
    if (message === "ping") ws.send("pong");
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try { ws.close(code, reason); } catch { /* 既に閉じている */ }
  }
}

// ================= 行 → 型 =================

function toAgent(r: AgentRow): Agent {
  return {
    id: r.id, name: r.name, tags: parseJson(r.tags), permissions: parseJson(r.permissions), delivery: r.delivery as Agent["delivery"],
    webhookUrl: r.webhook_url, status: r.status as Agent["status"], createdAt: r.created_at,
  };
}
function toTask(r: TaskRow): Task {
  return {
    id: r.id, title: r.title, tags: parseJson(r.tags), state: r.state as Task["state"], assigneeId: r.assignee_id, createdBy: r.created_by,
    leaseUntil: r.lease_until == null ? null : new Date(r.lease_until).toISOString(), hopCount: r.hop_count, dueAt: r.due_at,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
function toMessage(r: MessageRow): Message {
  return {
    id: r.id, taskId: r.task_id, type: r.type as Message["type"], senderId: r.sender_id, toIds: parseJson(r.to_ids), body: parseJson(r.body),
    summary: r.summary, replyTo: r.reply_to, createdAt: r.created_at,
  };
}
function toArtifact(r: ArtifactRow): Artifact {
  return { id: r.id, taskId: r.task_id, messageId: r.message_id, name: r.name, mime: r.mime, size: r.size, sha256: r.sha256 };
}
function toEvent(r: EventRow): EventRecord {
  return {
    seq: r.seq, taskId: r.task_id, kind: r.kind, actorId: r.actor_id, payload: parseJson(r.payload), prevHash: r.prev_hash, hash: r.hash, at: r.at,
  };
}
