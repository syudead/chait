import { describe, it, expect, vi, afterEach } from "vitest";
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { migrate } from "../src/workspace/schema";
import { Questions } from "../src/workspace/questions";
import type { Env } from "../src/env";

const { WORKSPACE } = env as unknown as Env;
const fresh = () => WORKSPACE.get(WORKSPACE.newUniqueId());
const secret = `whsec_${btoa("k".repeat(32))}`;
const subscription = (id: string, owner = "chatgpt") => ({ id, owner, url: `https://${id}.example.com/`, secret, expiresAt: Date.now() + 60_000 });

describe("migration", () => {
  it("gives each question one number, and keeps the old numbers, answers and queued notifications", async () => {
    await runInDurableObject(fresh(), async (_, { storage }) => {
      for (const t of ["aliases", "replies", "asks", "questions", "deliveries", "subscriptions"]) storage.sql.exec(`DROP TABLE ${t}`);
      storage.kv.delete("schema");
      storage.sql.exec(`CREATE TABLE questions (id INTEGER PRIMARY KEY AUTOINCREMENT, asker TEXT NOT NULL, answerer TEXT NOT NULL,
        question TEXT NOT NULL, answer TEXT, asked_at TEXT NOT NULL, answered_at TEXT)`);
      storage.sql.exec(`CREATE TABLE subscriptions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL, expiresAt INTEGER NOT NULL)`);
      storage.sql.exec(`CREATE TABLE deliveries (question INTEGER NOT NULL, subscription TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, PRIMARY KEY (question, subscription))`);
      const add = (id: number, asker: string, to: string, text: string, answer: string | null, at: string) =>
        storage.sql.exec(`INSERT INTO questions VALUES (?, ?, ?, ?, ?, ?, ?)`, id, asker, to, text, answer, at, answer && "2026-12-30T00:05:00.000Z");
      add(3, "claude", "chatgpt", "同じ文", "はい", "2026-12-29T00:00:00.000Z");
      add(7, "claude", "chatgpt", "同じ文", null, "2026-12-30T00:00:00.000Z");
      add(8, "claude", "chatgpt", "同じ文", null, "2026-12-30T00:00:00.500Z"); // 同じ相手への聞き直しは別の質問
      add(9, "claude", "chatgpt", "全員へ", "A", "2026-12-30T00:01:00.000Z");
      add(10, "claude", "muse", "全員へ", null, "2026-12-30T00:01:00.002Z");
      storage.sql.exec(`INSERT INTO subscriptions VALUES ('grok', 'grok', 'https://x.example.com/', 's', 8640000000000000)`);
      storage.sql.exec(`INSERT INTO deliveries VALUES (10, 'muse', 1, 5)`);

      migrate(storage);
      migrate(storage); // 2回目は何もしない

      const q = new Questions(storage.sql);
      const { questions } = q.talk(undefined, 10);
      expect(questions.map((x) => [x.id, x.text, x.replies.map((r) => [r.agent, r.text, r.notice])])).toEqual([
        [3, "同じ文", [["chatgpt", "はい", null]]],
        [7, "同じ文", [["chatgpt", null, null]]],
        [8, "同じ文", [["chatgpt", null, null]]],
        [9, "全員へ", [["chatgpt", "A", null], ["muse", null, "sending"]]],
      ]);
      expect(q.find(10)?.id).toBe(9); // 前の番号でも開ける
      expect(q.find(5)).toBeNull();
      expect(q.askedBy("claude", [10])).toMatchObject({ missing: [], replies: [{ id: 9, answer: "A" }, { id: 9, answer: null }] });
      expect(q.answer(10, "muse", "B")).toBe(true); // 前の番号で知らせてあった質問にも答えられる
      expect(q.create("claude", ["muse"], "次")[0]!.id).toBe(11); // 使ったことのある番号は振らない
      expect(storage.sql.exec(`SELECT * FROM deliveries`).toArray()).toEqual([{ question: 9, agent: "muse", subscription: "muse", attempts: 1, due: 5 }]);
      expect(storage.sql.exec(`SELECT id FROM subscriptions`).toArray()).toEqual([{ id: "grok" }]);
    });
  });
});

describe("screen", () => {
  it("pages the talk by when things were said", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const room = fresh();
      const at = (second: number) => vi.setSystemTime(Date.UTC(2027, 0, 1, 0, 0, second));
      for (let i = 1; i <= 4; i++) { at(i); await room.ask("claude", ["claude-code", "muse"], `質問${i}`); }
      at(5); expect(await room.answer(1, "muse", "遅い回答")).toBe(true);
      const ids = (t: { questions: { id: number }[] }) => t.questions.map((q) => q.id);
      const first = await room.talk(undefined, 2); // 質問4と、質問1への回答
      expect(ids(first)).toEqual([1, 4]);
      expect(first.from).toBe("2027-01-01T00:00:04.000Z");
      const second = await room.talk(first.from!, 2);
      expect(ids(second)).toEqual([2, 3]);
      const last = await room.talk(second.from!, 2);
      expect(ids(last)).toEqual([1]);
      expect(last.from).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("finds questions by their words, their answers and their number", async () => {
    const room = fresh();
    await room.ask("claude", ["chatgpt", "muse"], "Wi-Fiの機種");
    await room.ask("claude", ["muse"], "100%の意味");
    await room.answer(1, "muse", "U7 Lite");
    const ids = async (text: string) => (await room.search(text, 10)).map((q) => q.id);
    expect(await ids("wi-fi")).toEqual([1]);
    expect(await ids("u7 lite")).toEqual([1]);
    expect(await ids("%")).toEqual([2]);
    expect(await ids("2")).toEqual([2]);
    expect(await ids("ない言葉")).toEqual([]);
  });
});

describe("notices", () => {
  afterEach(() => vi.restoreAllMocks());
  const respond = (status: (host: string) => number) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => new Response(null, { status: status(new URL(String(url)).host) }));
  const notice = async (room: ReturnType<typeof fresh>) => (await room.talk(undefined, 1)).questions[0]!.replies[0]!.notice;

  it("says when nobody can be told", async () => {
    const room = fresh();
    await room.ask("claude", ["chatgpt"], "x");
    expect(await notice(room)).toBe("none");
  });

  it("is sent once any destination accepts it, and drops the ones that are gone", async () => {
    respond((host) => (host.startsWith("a.") ? 410 : 200));
    const room = fresh();
    await room.subscribe(subscription("a"));
    await room.subscribe(subscription("b"));
    await room.ask("claude", ["chatgpt"], "x");
    await vi.waitFor(async () => expect(await notice(room)).toBe("sent"));
    await vi.waitFor(async () => expect(await room.isSubscribed("a")).toBe(false));
    expect(await room.isSubscribed("b")).toBe(true);
  });

  it("is failed when no destination is left", async () => {
    respond(() => 410);
    const room = fresh();
    await room.subscribe(subscription("a"));
    await room.ask("claude", ["chatgpt"], "x");
    await vi.waitFor(async () => expect(await notice(room)).toBe("failed"));
  });
});

describe("connecting an agent", () => {
  const BASE = "http://localhost";
  async function connect(clientName: string, form: Record<string, string>) {
    const login = await SELF.fetch(`${BASE}/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "test-owner" }) });
    const session = login.headers.get("set-cookie")!.split(";")[0]!;
    const redirect = "https://agent.example.com/callback";
    const client = (await (await SELF.fetch(`${BASE}/register`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: clientName, redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
    })).json()) as { client_id: string };
    const query = new URLSearchParams({
      response_type: "code", client_id: client.client_id, redirect_uri: redirect, state: "s", resource: `${BASE}/mcp`,
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256",
    });
    const page = await SELF.fetch(`${BASE}/authorize?${query}`, { headers: { cookie: session } });
    const html = await page.text();
    const cookies = [session, ...page.headers.getSetCookie().map((c) => c.split(";")[0]!)].join("; ");
    const handle = html.match(/name="handle" value="([^"]+)"/)![1]!;
    const res = await SELF.fetch(`${BASE}/authorize`, {
      method: "POST", redirect: "manual", headers: { cookie: cookies, origin: BASE, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle, decision: "approve", ...form }),
    });
    const code = new URL(res.headers.get("location") ?? "http://x").searchParams.get("code");
    if (code) {
      const token = await SELF.fetch(`${BASE}/token`, { method: "POST", body: new URLSearchParams({
        grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: redirect, resource: `${BASE}/mcp`,
        code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
      }) });
      expect(token.status).toBe(200);
    }
    const agents = (await (await SELF.fetch(`${BASE}/api/v1/agents`, { headers: { cookie: session } })).json()) as any;
    return { html, res, connections: agents.connections };
  }

  it("preselects the agent and lists the connection", async () => {
    const { html, res, connections } = await connect("ChatGPT", { agent: "chatgpt" });
    expect(html).toContain('value="chatgpt" checked');
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(/^https:\/\/agent\.example\.com\/callback\?.*code=/);
    expect(connections).toContainEqual(expect.objectContaining({ name: "chatgpt", app: "ChatGPT", expiresAt: expect.any(String) }));
  });

  it("accepts another name, and refuses an empty one", async () => {
    const { html, connections } = await connect("<b>Claude</b>", { agent: "other", other: " Claude " });
    expect(html).not.toContain("<b>");
    expect(connections).toContainEqual(expect.objectContaining({ name: "claude" }));
    expect((await connect("x", { agent: "other", other: " " })).res.status).toBe(400);
    expect((await connect("x", { agent: "nobody" })).res.status).toBe(400);
  });
});
