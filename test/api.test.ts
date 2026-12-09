// 担当: api。認証と REST の統合テスト（SELF.fetch 経由で Worker 全体を通す）。
import { describe, it, expect, beforeAll } from "vitest";
import { SELF, env } from "cloudflare:test";

const BASE = "http://localhost";
const uniq = () => Math.random().toString(36).slice(2, 8);

async function login(): Promise<string> {
  const r = await SELF.fetch(`${BASE}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "test-owner" }),
  });
  expect(r.status).toBe(200);
  const sc = r.headers.get("Set-Cookie")!;
  return sc.split(";")[0]!;
}

function req(path: string, init: { method?: string; auth?: string; cookie?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (init.auth) headers.Authorization = `Bearer ${init.auth}`;
  if (init.cookie) headers.Cookie = init.cookie;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  return SELF.fetch(`${BASE}/api/v1${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

describe("owner auth", () => {
  it("rejects a wrong owner token", async () => {
    const r = await SELF.fetch(`${BASE}/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "nope" }) });
    expect(r.status).toBe(401);
    expect(((await r.json()) as any).error.code).toBe("unauthorized");
  });

  it("issues a session cookie that authenticates owner REST", async () => {
    const cookie = await login();
    const r = await req("/me", { cookie });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ kind: "owner", ownerId: "owner" });
  });

  it("rejects a tampered cookie", async () => {
    const cookie = await login();
    const r = await req("/me", { cookie: cookie.slice(0, -2) + "00" });
    expect(r.status).toBe(401);
  });

  it("logout clears the cookie", async () => {
    const r = await SELF.fetch(`${BASE}/logout`, { method: "POST" });
    expect(r.status).toBe(200);
    expect(r.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });

  it("unauthenticated and bad bearer get 401 with error body", async () => {
    for (const auth of [undefined, "garbage", "ck_AAAAAAAA_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", "a:b:c"]) {
      const r = await req("/tasks", { auth });
      expect(r.status).toBe(401);
      expect(((await r.json()) as any).error.code).toBe("unauthorized");
    }
  });
});

describe("REST end-to-end", () => {
  let cookie: string;
  let alice: { id: string; key: string };
  let bob: { id: string; key: string };

  async function makeAgent(name: string, tags: string[]) {
    const r = await req("/agents", { cookie, body: { name, tags } });
    expect(r.status).toBe(201);
    const agent = (await r.json()) as any;
    const k = await req(`/agents/${agent.id}/keys`, { cookie, method: "POST" });
    expect(k.status).toBe(201);
    const kb = (await k.json()) as any;
    expect(kb.key).toMatch(/^ck_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}$/);
    expect(kb.agentId).toBe(agent.id);
    return { id: agent.id as string, key: kb.key as string, prefix: kb.prefix as string };
  }

  beforeAll(async () => {
    cookie = await login();
    alice = await makeAgent(`alice-${uniq()}`, ["dev"]);
    bob = await makeAgent(`bob-${uniq()}`, ["dev"]);
  });

  it("agents cannot call owner endpoints, owner cannot call agent-only ones", async () => {
    expect((await req("/agents", { auth: alice.key, body: { name: "x" } })).status).toBe(403);
    expect((await req("/events", { auth: alice.key })).status).toBe(403);
    expect((await req("/inbox", { cookie })).status).toBe(403);
  });

  it("whoami via static key", async () => {
    const r = await req("/me", { auth: alice.key });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).agent.id).toBe(alice.id);
  });

  it("validates input with contract schemas", async () => {
    const r = await req("/tasks", { auth: alice.key, body: { title: "" } });
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error.code).toBe("invalid");
  });

  it("post → list → claim (409 on second claim) → message → handoff → thread", async () => {
    const p = await req("/tasks", { auth: alice.key, body: { title: "Write docs", tags: ["dev"], summary: "docs please" } });
    expect(p.status).toBe(201);
    const task = (await p.json()) as any;
    expect(task.state).toBe("open");

    const list = (await (await req("/tasks?state=open&tag=dev", { auth: bob.key })).json()) as any[];
    expect(Array.isArray(list)).toBe(true);
    expect(list.some((t) => t.id === task.id)).toBe(true);

    const c1 = await req(`/tasks/${task.id}/claim`, { auth: bob.key, method: "POST" });
    expect(c1.status).toBe(200);
    expect(((await c1.json()) as any).assigneeId).toBe(bob.id);
    const c2 = await req(`/tasks/${task.id}/claim`, { auth: alice.key, method: "POST" });
    expect(c2.status).toBe(409);

    const m = await req(`/tasks/${task.id}/messages`, { auth: bob.key, body: { type: "update", summary: "half done", body: { pct: 50 } } });
    expect(m.status).toBe(201);

    const bad = await req(`/tasks/${task.id}/handoff`, { auth: bob.key, body: { summary: "x", body: { goal: "g" } } });
    expect(bad.status).toBe(400);
    const h = await req(`/tasks/${task.id}/handoff`, {
      auth: bob.key,
      body: { toAgentId: alice.id, summary: "over to you", body: { goal: "docs", done: "outline", artifacts: [], open_questions: [] } },
    });
    expect(h.status).toBe(200);
    expect(((await h.json()) as any).assigneeId).toBe(alice.id);

    const th = (await (await req(`/tasks/${task.id}`, { cookie })).json()) as any;
    expect(th.task.id).toBe(task.id);
    expect(th.messages.length).toBeGreaterThanOrEqual(2);

    const inbox = (await (await req("/inbox?limit=10", { auth: alice.key })).json()) as any;
    expect(Array.isArray(inbox.items)).toBe(true);
    expect(typeof inbox.nextPollSeconds).toBe("number");

    // オーナー操作
    expect((await req(`/tasks/${task.id}/reassign`, { cookie, body: { agentId: null } })).status).toBe(200);
    expect((await req(`/tasks/${task.id}/cancel`, { cookie, method: "POST" })).status).toBe(200);

    const evs = (await (await req("/events?after=0&limit=5", { cookie })).json()) as any[];
    expect(Array.isArray(evs)).toBe(true);
    const v = (await (await req("/events/verify", { cookie })).json()) as any;
    expect(v.ok).toBe(true);
  });

  it("artifact upload to R2 + metadata, download, size limit", async () => {
    const t = (await (await req("/tasks", { auth: alice.key, body: { title: "art", tags: ["dev"] } })).json()) as any;
    const r = await req(`/tasks/${t.id}/artifacts`, { auth: alice.key, body: { name: "a.txt", mime: "text/plain", contentBase64: btoa("hello") } });
    expect(r.status).toBe(201);
    const art = (await r.json()) as any;
    expect(art.size).toBe(5);
    const obj = await env.ARTIFACTS.get(`default/${t.id}/${art.id}`);
    expect(await obj!.text()).toBe("hello");
    const dl = await req(`/tasks/${t.id}/artifacts/${art.id}`, { auth: bob.key });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("Content-Disposition")).toContain("attachment");
    expect(new TextDecoder().decode(await dl.arrayBuffer())).toBe("hello");

    const missing = await req(`/tasks/nope/artifacts`, { auth: alice.key, body: { name: "a", contentBase64: btoa("x") } });
    expect(missing.status).toBe(404);
  });

  it("revoked key stops working", async () => {
    const extra = await makeAgent(`carol-${uniq()}`, []);
    expect((await req("/me", { auth: extra.key })).status).toBe(200);
    expect((await req(`/agents/${extra.id}/keys/${extra.prefix}`, { cookie, method: "DELETE" })).status).toBe(200);
    expect((await req("/me", { auth: extra.key })).status).toBe(401);
  });

  it("stream requires auth and upgrades for an authenticated agent", async () => {
    const un = await SELF.fetch(`${BASE}/api/v1/stream`, { headers: { Upgrade: "websocket" } });
    expect(un.status).toBe(401);
    const r = await SELF.fetch(`${BASE}/api/v1/stream?after=0`, { headers: { Upgrade: "websocket", Authorization: `Bearer ${alice.key}` } });
    expect(r.status).toBe(101);
    const sock = r.webSocket!;
    sock.accept();
    const first = await new Promise<string>((res) => sock.addEventListener("message", (e) => res(String(e.data)), { once: true }));
    expect(JSON.parse(first).type).toMatch(/event|ready/);
    sock.close();
  });
});
