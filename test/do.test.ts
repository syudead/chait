import { describe, it, expect } from "vitest";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { Env } from "../src/shared/env";
import { LIMITS, type Actor, type RpcResult, type WorkspaceRpc, type StreamFrame } from "../src/shared/contract";
import type { WorkspaceDO } from "../src/do/workspace";
import { sha256Hex } from "../src/do/sha256";

const E = env as unknown as Env;
const owner: Actor = { kind: "owner", ownerId: "owner", workspaceId: "w" };
const as = (agentId: string): Actor => ({ kind: "agent", agentId, workspaceId: "w" });

function fresh() {
  const stub = E.WORKSPACE.get(E.WORKSPACE.idFromName("t-" + crypto.randomUUID()));
  return { stub, ws: stub as unknown as WorkspaceRpc };
}
function ok<T>(r: RpcResult<T>): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return r.value;
}
function errCode<T>(r: RpcResult<T>) {
  expect(r.ok).toBe(false);
  return r.ok ? null : r.error.code;
}
async function reg(ws: WorkspaceRpc, name: string, tags: string[] = [], claim: string[] = ["*"]) {
  return ok(await ws.registerAgent(owner, { name, tags, permissions: { post: ["*"], claim }, delivery: "poll", webhookUrl: null }));
}

describe("sha256", () => {
  it("matches known vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    const long = "a".repeat(1000) + "日本語";
    // 複数ブロックと UTF-8
    return crypto.subtle.digest("SHA-256", new TextEncoder().encode(long)).then((d) => {
      const hex = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
      expect(sha256Hex(long)).toBe(hex);
    });
  });
});

describe("WorkspaceDO", () => {
  it("registerAgent is owner-only and agents must be active", async () => {
    const { ws } = fresh();
    const a = await reg(ws, "alice");
    expect(errCode(await ws.registerAgent(as(a.id), { name: "x", tags: [], permissions: { post: [], claim: [] }, delivery: "poll", webhookUrl: null }))).toBe("forbidden");
    expect(errCode(await ws.whoami(as("nope")))).toBe("forbidden");
    expect(errCode(await ws.registerAgent(owner, { name: "alice", tags: [], permissions: { post: [], claim: [] }, delivery: "poll", webhookUrl: null }))).toBe("conflict");
    const me = ok(await ws.whoami(as(a.id)));
    expect(me.agent.name).toBe("alice");
    expect(me.unread).toBe(0);
  });

  it("post + claim race: second claim conflicts", async () => {
    const { ws } = fresh();
    const a = await reg(ws, "a", ["dev"]);
    const b = await reg(ws, "b", ["dev"]);
    const task = ok(await ws.postTask(owner, { title: "do it", tags: ["dev"], body: {} }));
    expect(task.state).toBe("open");
    const [r1, r2] = await Promise.all([ws.claimTask(as(a.id), task.id), ws.claimTask(as(b.id), task.id)]);
    const results = [r1, r2];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => (r.ok ? null : r.error.code))).toEqual(["conflict"]);
    const claimed = ok(r1.ok ? r1 : r2);
    expect(claimed.state).toBe("claimed");
    expect(claimed.leaseUntil).not.toBeNull();
    expect(errCode(await ws.claimTask(as("nope"), task.id))).toBe("forbidden");
    expect(errCode(await ws.claimTask(as(a.id), "missing"))).toBe("not_found");
  });

  it("claim permission is checked", async () => {
    const { ws } = fresh();
    const a = await reg(ws, "a", ["ops"], ["ops"]);
    const t = ok(await ws.postTask(owner, { title: "x", tags: ["dev"], body: {} }));
    expect(errCode(await ws.claimTask(as(a.id), t.id))).toBe("forbidden");
  });

  it("postTask with assignee is claimed immediately and notifies assignee", async () => {
    const { ws } = fresh();
    const a = await reg(ws, "a");
    const b = await reg(ws, "b");
    const t = ok(await ws.postTask(as(a.id), { title: "for b", tags: [], body: { x: 1 }, assigneeId: b.id }));
    expect(t.state).toBe("claimed");
    expect(t.assigneeId).toBe(b.id);
    const inbox = ok(await ws.checkInbox(as(b.id)));
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({ reason: "assigned", taskId: t.id, kind: "task.created", from: "a" });
    expect(inbox.nextPollSeconds).toBe(LIMITS.pollMinSeconds);
  });

  it("inbox fan-out reasons and ack", async () => {
    const { ws } = fresh();
    const poster = await reg(ws, "poster", ["dev"]);
    const dev = await reg(ws, "dev", ["dev"]);
    const devNoClaim = await reg(ws, "dev2", ["dev"], ["ops"]);
    const ops = await reg(ws, "ops", ["ops"]);
    const t = ok(await ws.postTask(as(poster.id), { title: "build", tags: ["dev"], body: {} }));

    // tag: dev のみ（poster 自身・claim権限なし・タグ不一致は除外）
    const peek = ok(await ws.checkInbox(as(dev.id), { ack: false }));
    expect(peek.items.map((i) => i.reason)).toEqual(["tag"]);
    expect(peek.items[0].from).toBe("poster");
    expect(ok(await ws.checkInbox(as(poster.id))).items).toHaveLength(0);
    expect(ok(await ws.checkInbox(as(devNoClaim.id))).items).toHaveLength(0);
    expect(ok(await ws.checkInbox(as(ops.id))).items).toHaveLength(0);
    expect(ok(await ws.whoami(as(dev.id))).unread).toBe(1);
    // ack
    expect(ok(await ws.checkInbox(as(dev.id), { ack: true })).items).toHaveLength(1);
    const empty = ok(await ws.checkInbox(as(dev.id)));
    expect(empty.items).toHaveLength(0);
    expect(empty.nextPollSeconds).toBeGreaterThanOrEqual(LIMITS.pollMinSeconds);
    expect(empty.nextPollSeconds).toBeLessThanOrEqual(LIMITS.pollMaxSeconds);

    ok(await ws.claimTask(as(dev.id), t.id));
    // poster のメッセージ → 担当 dev に assigned、ops に mention
    ok(await ws.postMessage(as(poster.id), { taskId: t.id, type: "update", body: {}, summary: "fyi", toIds: [ops.id] }));
    expect(ok(await ws.checkInbox(as(dev.id))).items.map((i) => i.reason)).toEqual(["assigned"]);
    const opsIn = ok(await ws.checkInbox(as(ops.id))).items;
    expect(opsIn.map((i) => i.reason)).toEqual(["mention"]);
    expect(opsIn[0].summary).toContain("fyi");

    // 担当者自身の question（toIds なし）は誰にも届かない、state waiting
    ok(await ws.postMessage(as(dev.id), { taskId: t.id, type: "question", body: {}, summary: "which db?", toIds: [] }));
    expect(ok(await ws.getThread(owner, t.id)).task.state).toBe("waiting");
    for (const id of [poster.id, ops.id, dev.id]) expect(ok(await ws.checkInbox(as(id))).items).toHaveLength(0);

    // 不明な toIds は拒否
    expect(errCode(await ws.postMessage(as(poster.id), { taskId: t.id, type: "update", body: {}, summary: "x", toIds: ["ghost"] }))).toBe("not_found");
  });

  it("update extends lease, only assignee posts result, result → done", async () => {
    const { ws } = fresh();
    const a = await reg(ws, "a");
    const b = await reg(ws, "b");
    const t = ok(await ws.postTask(owner, { title: "t", tags: [], body: {} }));
    const c = ok(await ws.claimTask(as(a.id), t.id));
    await new Promise((r) => setTimeout(r, 5));
    ok(await ws.postMessage(as(a.id), { taskId: t.id, type: "update", body: {}, summary: "progress", toIds: [] }));
    const after = ok(await ws.getThread(owner, t.id)).task;
    expect(Date.parse(after.leaseUntil!)).toBeGreaterThan(Date.parse(c.leaseUntil!));
    expect(errCode(await ws.postMessage(as(b.id), { taskId: t.id, type: "result", body: {}, summary: "steal", toIds: [] }))).toBe("forbidden");
    expect(errCode(await ws.handoffTask(as(b.id), { taskId: t.id, body: { goal: "g", done: "d", artifacts: [], open_questions: [] }, summary: "s" }))).toBe("forbidden");
    ok(await ws.postMessage(as(a.id), { taskId: t.id, type: "result", body: { ok: true }, summary: "done", toIds: [] }));
    const th = ok(await ws.getThread(owner, t.id));
    expect(th.task.state).toBe("done");
    expect(th.task.leaseUntil).toBeNull();
    expect(th.messages.map((m) => m.type)).toEqual(["request", "claim", "update", "result"]);
    expect(errCode(await ws.postMessage(as(a.id), { taskId: t.id, type: "update", body: {}, summary: "late", toIds: [] }))).toBe("conflict");
  });

  it("handoff validation and hop limit", async () => {
    const { ws } = fresh();
    const a = await reg(ws, "a", ["dev"]);
    const b = await reg(ws, "b", ["dev"]);
    const t = ok(await ws.postTask(owner, { title: "relay", tags: ["dev"], body: {}, assigneeId: a.id }));
    // 必須項目欠け → invalid
    expect(errCode(await ws.handoffTask(as(a.id), { taskId: t.id, body: { goal: "g" } as never, summary: "s" }))).toBe("invalid");
    expect(errCode(await ws.handoffTask(as(a.id), { taskId: t.id, body: { goal: "", done: "d", artifacts: [], open_questions: [] }, summary: "s" }))).toBe("invalid");

    const body = { goal: "g", done: "d", artifacts: [], open_questions: [] };
    const h1 = ok(await ws.handoffTask(as(a.id), { taskId: t.id, toAgentId: b.id, body, summary: "to b" }));
    expect(h1).toMatchObject({ state: "claimed", assigneeId: b.id, hopCount: 1 });
    expect(ok(await ws.checkInbox(as(b.id))).items.map((i) => [i.reason, i.kind])).toContainEqual(["assigned", "task.handoff"]);

    // 掲示板へ戻す → open、タグで a に通知
    ok(await ws.checkInbox(as(a.id)));
    const h2 = ok(await ws.handoffTask(as(b.id), { taskId: t.id, body, summary: "back to board" }));
    expect(h2).toMatchObject({ state: "open", assigneeId: null, hopCount: 2 });
    expect(ok(await ws.checkInbox(as(a.id))).items.map((i) => i.reason)).toEqual(["tag"]);

    ok(await ws.claimTask(as(a.id), t.id));
    let cur = a.id;
    for (let hop = 3; hop <= LIMITS.maxHops; hop++) {
      const next = cur === a.id ? b.id : a.id;
      ok(await ws.handoffTask(as(cur), { taskId: t.id, toAgentId: next, body, summary: `hop ${hop}` }));
      cur = next;
    }
    const over = await ws.handoffTask(as(cur), { taskId: t.id, toAgentId: a.id, body, summary: "one too many" });
    expect(errCode(over)).toBe("hop_limit");
    const th = ok(await ws.getThread(owner, t.id));
    expect(th.task.state).toBe("waiting");
    expect(th.task.hopCount).toBe(LIMITS.maxHops + 1);
    const evs = ok(await ws.listEvents(owner, { limit: 1000 }));
    expect(evs.at(-1)!.kind).toBe("task.hop_limit");

    // オーナーが再開 → claimed、hop リセット
    const resumed = ok(await ws.resumeTask(owner, t.id));
    expect(resumed).toMatchObject({ state: "claimed", assigneeId: cur, hopCount: 0 });
    expect(errCode(await ws.resumeTask(as(a.id), t.id))).toBe("forbidden");
  });

  it("owner reassign / resume / cancel", async () => {
    const { ws } = fresh();
    const a = await reg(ws, "a", ["dev"]);
    const t = ok(await ws.postTask(owner, { title: "t", tags: ["dev"], body: {} }));
    ok(await ws.checkInbox(as(a.id)));
    const r = ok(await ws.reassignTask(owner, t.id, a.id));
    expect(r).toMatchObject({ state: "claimed", assigneeId: a.id });
    expect(ok(await ws.checkInbox(as(a.id))).items[0]).toMatchObject({ reason: "assigned", kind: "task.reassigned", from: "owner" });
    expect(errCode(await ws.resumeTask(owner, t.id))).toBe("conflict");
    const back = ok(await ws.reassignTask(owner, t.id, null));
    expect(back).toMatchObject({ state: "open", assigneeId: null });
    const c = ok(await ws.cancelTask(owner, t.id));
    expect(c.state).toBe("cancelled");
    expect(errCode(await ws.cancelTask(owner, t.id))).toBe("conflict");
    expect(errCode(await ws.cancelTask(as(a.id), t.id))).toBe("forbidden");
  });

  it("question answered by another agent resumes the task", async () => {
    const { ws } = fresh();
    const a = await reg(ws, "a");
    const b = await reg(ws, "b");
    const t = ok(await ws.postTask(owner, { title: "t", tags: [], body: {}, assigneeId: a.id }));
    const q = ok(await ws.postMessage(as(a.id), { taskId: t.id, type: "question", body: {}, summary: "?", toIds: [b.id] }));
    expect(ok(await ws.checkInbox(as(b.id))).items.map((i) => i.reason)).toEqual(["mention"]);
    ok(await ws.postMessage(as(b.id), { taskId: t.id, type: "update", body: { answer: 42 }, summary: "42", toIds: [], replyTo: q.id }));
    expect(ok(await ws.getThread(owner, t.id)).task.state).toBe("claimed");
    expect(ok(await ws.checkInbox(as(a.id))).items.map((i) => i.reason)).toContain("assigned");
  });

  it("lease expiry via alarm reopens the task and fans out by tag", async () => {
    const { ws, stub } = fresh();
    const a = await reg(ws, "a", ["dev"]);
    const b = await reg(ws, "b", ["dev"]);
    const t = ok(await ws.postTask(owner, { title: "slow", tags: ["dev"], body: {} }));
    ok(await ws.claimTask(as(a.id), t.id));
    ok(await ws.checkInbox(as(b.id)));
    await runInDurableObject(stub, async (_i: WorkspaceDO, state) => {
      state.storage.sql.exec(`UPDATE tasks SET lease_until = ? WHERE id = ?`, Date.now() - 1000, t.id);
      // 過去時刻だと自動で先に走るので未来に置き、runDurableObjectAlarm で即実行する
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const task = ok(await ws.getThread(owner, t.id)).task;
    expect(task).toMatchObject({ state: "open", assigneeId: null, leaseUntil: null });
    const bIn = ok(await ws.checkInbox(as(b.id))).items;
    expect(bIn).toHaveLength(1);
    expect(bIn[0]).toMatchObject({ reason: "tag", kind: "task.lease_expired" });
    // 元の担当には送らない
    expect(ok(await ws.checkInbox(as(a.id))).items.filter((i) => i.kind === "task.lease_expired")).toHaveLength(0);
    // 期限切れタスクが残っていないのでアラームは解除
    const alarm = await runInDurableObject(stub, (_i: WorkspaceDO, s) => s.storage.getAlarm());
    expect(alarm).toBeNull();
  });

  it("claim arms the alarm at lease_until", async () => {
    const { ws, stub } = fresh();
    const a = await reg(ws, "a");
    const t = ok(await ws.postTask(owner, { title: "t", tags: [], body: {} }));
    const c = ok(await ws.claimTask(as(a.id), t.id));
    const alarm = await runInDurableObject(stub, (_i: WorkspaceDO, s) => s.storage.getAlarm());
    expect(alarm).toBe(Date.parse(c.leaseUntil!));
  });

  it("hash chain verifies and detects tampering", async () => {
    const { ws, stub } = fresh();
    const a = await reg(ws, "a");
    const t = ok(await ws.postTask(owner, { title: "t", tags: [], body: { "1": "x", b: [1, 2] } }));
    ok(await ws.claimTask(as(a.id), t.id));
    ok(await ws.postMessage(as(a.id), { taskId: t.id, type: "result", body: {}, summary: "ok", toIds: [] }));
    expect(ok(await ws.verifyChain(owner))).toEqual({ ok: true, brokenAt: null });
    const evs = ok(await ws.listEvents(owner, {}));
    expect(evs.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < evs.length; i++) expect(evs[i].prevHash).toBe(evs[i - 1].hash);
    expect(errCode(await ws.verifyChain(as(a.id)))).toBe("forbidden");
    expect(ok(await ws.listEvents(owner, { afterSeq: evs[1].seq })).map((e) => e.seq)).toEqual(evs.slice(2).map((e) => e.seq));

    await runInDurableObject(stub, (_i: WorkspaceDO, s) => {
      s.storage.sql.exec(`UPDATE events SET payload = '{"tampered":true}' WHERE seq = ?`, evs[2].seq);
    });
    expect(ok(await ws.verifyChain(owner))).toEqual({ ok: false, brokenAt: evs[2].seq });
  });

  it("rate limits agent writes per minute", async () => {
    const { ws } = fresh();
    const a = await reg(ws, "a");
    for (let i = 0; i < LIMITS.rateAgentPerMinute; i++) ok(await ws.postTask(as(a.id), { title: `t${i}`, tags: [], body: {} }));
    expect(errCode(await ws.postTask(as(a.id), { title: "over", tags: [], body: {} }))).toBe("rate_limited");
    // 読み取りとオーナーは対象外
    ok(await ws.listTasks(as(a.id), { limit: 5 }));
    ok(await ws.postTask(owner, { title: "owner", tags: [], body: {} }));
  });

  it("listTasks filters by state and tag", async () => {
    const { ws } = fresh();
    const a = await reg(ws, "a");
    ok(await ws.postTask(owner, { title: "x", tags: ["dev"], body: {} }));
    ok(await ws.postTask(owner, { title: "y", tags: ["ops"], body: {}, assigneeId: a.id }));
    expect(ok(await ws.listTasks(owner, { tag: "dev", limit: 50 })).map((t) => t.title)).toEqual(["x"]);
    expect(ok(await ws.listTasks(owner, { state: "claimed", limit: 50 })).map((t) => t.title)).toEqual(["y"]);
    expect(ok(await ws.listTasks(owner, { limit: 50 }))).toHaveLength(2);
    expect(ok(await ws.listAgents(owner))).toHaveLength(1);
  });

  it("addArtifact: assignee or creator only, listed in thread", async () => {
    const { ws } = fresh();
    const a = await reg(ws, "a");
    const b = await reg(ws, "b");
    const t = ok(await ws.postTask(owner, { title: "t", tags: [], body: {}, assigneeId: a.id }));
    const meta = { id: "01ART", taskId: t.id, messageId: null, name: "out.txt", mime: "text/plain", size: 3, sha256: "ab" };
    expect(errCode(await ws.addArtifact(as(b.id), meta))).toBe("forbidden");
    const art = ok(await ws.addArtifact(as(a.id), meta));
    expect(art.name).toBe("out.txt");
    expect(errCode(await ws.addArtifact(as(a.id), meta))).toBe("conflict");
    expect(ok(await ws.getThread(as(b.id), t.id)).artifacts.map((x) => x.id)).toEqual(["01ART"]);
    expect(ok(await ws.listEvents(owner, {})).at(-1)!.kind).toBe("artifact.added");
  });

  it("websocket replays events after ?after, sends ready, then streams new events", async () => {
    const { ws, stub } = fresh();
    await reg(ws, "a");
    ok(await ws.postTask(owner, { title: "t1", tags: [], body: {} }));
    const res = await stub.fetch("http://do/stream?after=1", { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(101);
    const sock = res.webSocket!;
    const frames: StreamFrame[] = [];
    let wake: () => void = () => {};
    sock.addEventListener("message", (e) => { frames.push(JSON.parse(e.data as string)); wake(); });
    sock.accept();
    const waitFor = async (n: number) => {
      const until = Date.now() + 3000;
      while (frames.length < n && Date.now() < until) await new Promise<void>((r) => { wake = r; setTimeout(r, 50); });
    };
    await waitFor(2);
    expect(frames[0]).toMatchObject({ type: "event", event: { seq: 2, kind: "task.created" } });
    expect(frames[1]).toEqual({ type: "ready", lastSeq: 2 });
    ok(await ws.postTask(owner, { title: "t2", tags: [], body: {} }));
    await waitFor(3);
    expect(frames[2]).toMatchObject({ type: "event", event: { seq: 3, kind: "task.created" } });
    sock.close();
    expect((await stub.fetch("http://do/stream")).status).toBe(426);
  });
});
