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
  it("keeps the numbers, answers and queued notifications of the first schema", async () => {
    await runInDurableObject(fresh(), async (_, { storage }) => {
      for (const t of ["replies", "asks", "questions", "deliveries", "subscriptions"]) storage.sql.exec(`DROP TABLE ${t}`);
      storage.kv.delete("schema");
      storage.sql.exec(`CREATE TABLE questions (id INTEGER PRIMARY KEY AUTOINCREMENT, asker TEXT NOT NULL, answerer TEXT NOT NULL,
        question TEXT NOT NULL, answer TEXT, asked_at TEXT NOT NULL, answered_at TEXT)`);
      storage.sql.exec(`CREATE TABLE subscriptions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL, expiresAt INTEGER NOT NULL)`);
      storage.sql.exec(`CREATE TABLE deliveries (question INTEGER NOT NULL, subscription TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, PRIMARY KEY (question, subscription))`);
      const add = (id: number, asker: string, to: string, text: string, answer: string | null, at: string) =>
        storage.sql.exec(`INSERT INTO questions VALUES (?, ?, ?, ?, ?, ?, ?)`, id, asker, to, text, answer, at, answer && "2026-12-30T00:05:00.000Z");
      add(3, "claude", "chatgpt", "同じ文", "はい", "2026-12-29T00:00:00.000Z");
      add(7, "claude", "chatgpt", "全員へ", "A", "2026-12-30T00:00:00.000Z");
      add(8, "claude", "muse", "全員へ", null, "2026-12-30T00:00:00.002Z");
      add(9, "claude", "chatgpt", "同じ文", null, "2026-12-30T00:01:00.000Z");
      add(10, "claude", "chatgpt", "同じ文", null, "2026-12-30T00:01:00.500Z"); // 同じ相手への聞き直しは別の質問
      storage.sql.exec(`INSERT INTO subscriptions VALUES ('grok', 'grok', 'https://x.example.com/', 's', 8640000000000000)`);
      storage.sql.exec(`INSERT INTO deliveries VALUES (8, 'muse', 1, 5)`);

      migrate(storage);
      migrate(storage); // 2回目は何もしない

      const q = new Questions(storage.sql);
      const { questions } = q.page({ limit: 10 });
      expect(questions.map((x) => [x.text, x.replies.map((r) => [r.id, r.agent, r.text, r.notice])])).toEqual([
        ["同じ文", [[10, "chatgpt", null, null]]],
        ["同じ文", [[9, "chatgpt", null, null]]],
        ["全員へ", [[7, "chatgpt", "A", null], [8, "muse", null, "sending"]]],
        ["同じ文", [[3, "chatgpt", "はい", null]]],
      ]);
      expect(q.askedBy("claude", [7])).toMatchObject([{ id: 7, answer: "A" }]);
      expect(q.create("claude", ["muse"], "次")[0]!.id).toBe(11);
      expect(storage.sql.exec(`SELECT * FROM deliveries`).toArray()).toHaveLength(1);
      expect(storage.sql.exec(`SELECT id FROM subscriptions`).toArray()).toEqual([{ id: "grok" }]);
    });
  });
});

describe("screen", () => {
  it("pages from new to old and filters the waiting ones", async () => {
    const room = fresh();
    for (let i = 1; i <= 5; i++) await room.ask("claude", ["claude-code", "muse"], `質問${i}`);
    for (const id of [1, 2, 3]) expect(await room.answer(id, id % 2 ? "claude-code" : "muse", "はい")).toBe(true); // 質問1は両方、2は片方
    const texts = (p: { questions: { text: string }[] }) => p.questions.map((q) => q.text);
    const first = await room.page({ limit: 2 });
    expect(texts(first)).toEqual(["質問5", "質問4"]);
    expect(texts(await room.page({ limit: 3, before: first.next! }))).toEqual(["質問3", "質問2", "質問1"]);
    const waiting = await room.page({ limit: 10, waiting: true });
    expect(texts(waiting)).toEqual(["質問5", "質問4", "質問3", "質問2"]);
    expect(waiting.next).toBeNull();
  });
});

describe("notices", () => {
  afterEach(() => vi.restoreAllMocks());
  const respond = (status: (host: string) => number) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => new Response(null, { status: status(new URL(String(url)).host) }));
  const notice = async (room: ReturnType<typeof fresh>) => (await room.page({ limit: 1 })).questions[0]!.replies[0]!.notice;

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
