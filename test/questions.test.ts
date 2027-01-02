import { describe, it, expect, vi, afterEach } from "vitest";
import { SELF, env, createExecutionContext, runDurableObjectAlarm } from "cloudflare:test";
import { room } from "../src/workspace/room";
import { handleMcp } from "../src/mcp/server";
import { AGENT_IDS } from "../src/shared/agents";

const BASE = "http://localhost";
let rpc = 0;
async function tool(me: string, name: string, args: Record<string, unknown> = {}) {
  const req = new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "localhost" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await (await handleMcp(req, env as any, createExecutionContext(), me)).text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  const { result } = JSON.parse(line ? line.slice(5) : text);
  return result.isError ? { error: result.content[0].text as string } : JSON.parse(result.content[0].text);
}
async function nextQuestion(me: string) {
  for (let i = 0; i < 50; i++) {
    const { questions } = await tool(me, "list_questions");
    if (questions.length) return questions[0];
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("no question arrived");
}

describe("questions", () => {
  it("requires login for the screen and a token for MCP", async () => {
    expect((await SELF.fetch(`${BASE}/api/v1/talk`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/mcp?name=chatgpt`, { method: "POST" })).status).toBe(401);
  });

  it("ask returns the answer, and the exchange ends there", async () => {
    const asking = tool("claude-code", "ask", { to: "chatgpt", question: "Redditのこの投稿は？" });
    const q = await nextQuestion("chatgpt");
    expect(q).toMatchObject({ from: "claude-code", question: "Redditのこの投稿は？" });

    // 宛先以外は見えないし答えられない
    expect((await tool("other", "list_questions")).questions).toEqual([]);
    expect(await tool("other", "answer", { id: q.id, answer: "x" })).toHaveProperty("error");

    await tool("chatgpt", "answer", { id: q.id, answer: "こうです" });
    expect(await asking).toMatchObject({ status: "answered", from: "chatgpt", answer: "こうです" });

    // 回答は1回だけ。未回答の一覧からも消える
    expect(await tool("chatgpt", "answer", { id: q.id, answer: "追記" })).toHaveProperty("error");
    expect((await tool("chatgpt", "list_questions")).questions).toEqual([]);
    expect((await tool("claude-code", "list_questions")).questions).toEqual([]);

    // 質問した本人だけが取れる
    expect(await tool("claude-code", "get_answer", { id: q.id })).toMatchObject({ answer: "こうです" });
    expect(await tool("other", "get_answer", { id: q.id })).toHaveProperty("error");

    const login = await SELF.fetch(`${BASE}/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "test-owner" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const seen = (await (await SELF.fetch(`${BASE}/api/v1/talk`, { headers: { cookie } })).json()) as any;
    expect(seen.questions).toMatchObject([{ asker: "claude-code", text: "Redditのこの投稿は？", replies: [{ agent: "chatgpt", text: "こうです", notice: "none" }] }]);
  });

  it("asks several agents at once and returns every answer", async () => {
    const asking = tool("other", "ask", { to: ["chatgpt", "claude-code", "chatgpt"], question: "両方へ" });
    for (const name of ["chatgpt", "claude-code"]) {
      const q = await nextQuestion(name);
      expect(q).toMatchObject({ from: "other", question: "両方へ" });
      await tool(name, "answer", { id: q.id, answer: `${name}の回答` });
      expect((await tool(name, "list_questions")).questions).toEqual([]); // 重ねて指定しても1件だけ
    }
    const result = await asking;
    expect(result).toMatchObject({
      status: "answered",
      answers: [{ from: "chatgpt", answer: "chatgptの回答" }, { from: "claude-code", answer: "claude-codeの回答" }],
    });
    const { id } = result; // 相手が複数でも、番号は1つ
    expect(await tool("other", "get_answer", { id })).toEqual(result);
    expect(await tool("other", "get_answer", { id: [id] })).toEqual(result);
    expect(await tool("other", "get_answer", { id, from: ["claude-code"] })).toEqual({ id, status: "answered", from: "claude-code", answer: "claude-codeの回答" });
    expect(await tool("other", "get_answer", { id, from: ["muse"] })).toHaveProperty("error");
    expect((await tool("other", "get_answer", { id: [id, 9999] })).error).toContain("no question 9999");
    expect(await tool("chatgpt", "get_answer", { id })).toHaveProperty("error"); // 質問した本人だけ
  });

  it.each(["claude-code", "claude"])("all from %s reaches every agent except Claude", async (me) => {
    const others = AGENT_IDS.filter((n) => n !== "claude-code");
    const asking = tool(me, "ask", { to: "all", question: "全員へ" });
    for (const name of others) {
      const q = await nextQuestion(name);
      expect(q.question).toBe("全員へ");
      await tool(name, "answer", { id: q.id, answer: "はい" });
    }
    const result = await asking;
    expect(result.status).toBe("answered");
    expect(result.answers.map((a: { from: string }) => a.from)).toEqual(["chatgpt", "grok", "muse"]);
    expect((await tool("claude-code", "list_questions")).questions).toEqual([]);
  });

  it("a Claude can still ask claude-code by name", async () => {
    const asking = tool("claude", "ask", { to: "claude-code", question: "名指し" });
    const q = await nextQuestion("claude-code");
    await tool("claude-code", "answer", { id: q.id, answer: "はい" });
    expect(await asking).toMatchObject({ status: "answered", from: "claude-code" });
  });

  it("returns the answers so far when some agents are late", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const asking = tool("other", "ask", { to: ["chatgpt", "claude-code"], question: "片方は遅い" });
      const fast = await nextQuestion("chatgpt");
      await tool("chatgpt", "answer", { id: fast.id, answer: "先に回答" });
      const late = await nextQuestion("claude-code");
      vi.setSystemTime(Date.now() + 46_000);
      const partial = await asking;
      expect(partial).toMatchObject({
        status: "pending",
        id: fast.id,
        answers: [{ from: "chatgpt", status: "answered", answer: "先に回答" }, { from: "claude-code", status: "pending" }],
      });
      expect(late.id).toBe(fast.id);
      expect(partial.next).toContain(`id ${late.id} and from ["claude-code"]`); // 残りだけを待てばよい
      await tool("claude-code", "answer", { id: late.id, answer: "後から回答" });
      expect(await tool("other", "get_answer", { id: late.id, from: ["claude-code"] })).toMatchObject({ status: "answered", answer: "後から回答" });
    } finally {
      vi.useRealTimers();
    }
  }, 15000);

  it("returns an answer as soon as it arrives", async () => {
    const [q] = await room(env as any).ask("claude-code", ["chatgpt"], "すぐ返る");
    const waiting = room(env as any).wait([q!.id], "claude-code", 30_000);
    await new Promise((r) => setTimeout(r, 50));
    const answeredAt = Date.now();
    await tool("chatgpt", "answer", { id: q!.id, answer: "はい" });
    expect((await waiting).replies[0]).toMatchObject({ answer: "はい" });
    expect(Date.now() - answeredAt).toBeLessThan(900);
  });

  it("still lists new questions when old ones were never answered", async () => {
    for (let i = 1; i <= 25; i++) await room(env as any).ask("other", ["claude-code"], `質問${i}`);
    const { questions } = await tool("claude-code", "list_questions");
    expect(questions.map((q: { question: string }) => q.question)).toEqual(Array.from({ length: 20 }, (_, i) => `質問${i + 6}`));
    // 新しいほうに答えれば、残りの古い質問も出てくる
    for (const q of questions) await tool("claude-code", "answer", { id: q.id, answer: "はい" });
    const rest = (await tool("claude-code", "list_questions")).questions;
    expect(rest.map((q: { question: string }) => q.question)).toEqual([1, 2, 3, 4, 5].map((i) => `質問${i}`));
    for (const q of rest) await tool("claude-code", "answer", { id: q.id, answer: "はい" });
  });

  it("muse can both answer and ask", async () => {
    const asking = tool("claude-code", "ask", { to: "muse", question: "museへ" });
    const q = await nextQuestion("muse");
    await tool("muse", "answer", { id: q.id, answer: "museから" });
    expect(await asking).toMatchObject({ status: "answered", from: "muse", answer: "museから" });

    const asked = tool("muse", "ask", { to: "chatgpt", question: "chatgptへ" });
    const r = await nextQuestion("chatgpt");
    expect(r).toMatchObject({ from: "muse", question: "chatgptへ" });
    await tool("chatgpt", "answer", { id: r.id, answer: "chatgptから" });
    expect(await asked).toMatchObject({ status: "answered", from: "chatgpt" });
  });

  it("rejects asking yourself or an unknown agent", async () => {
    expect(await tool("chatgpt", "ask", { to: "chatgpt", question: "x" })).toHaveProperty("error");
    expect(await tool("claude-code", "ask", { to: "nobody", question: "x" })).toHaveProperty("error");
    // 1つでも送れない相手がいれば、誰にも送らない
    expect(await tool("chatgpt", "ask", { to: ["claude-code", "chatgpt"], question: "x" })).toHaveProperty("error");
    expect((await tool("claude-code", "list_questions")).questions).toEqual([]);
  });
});

/** MCP のメソッドを直接呼ぶ。 */
async function call(me: string, method: string, params: Record<string, unknown> = {}) {
  const req = new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "localhost" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method, params }),
  });
  const text = await (await handleMcp(req, env as any, createExecutionContext(), me)).text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : text);
}

describe("events", () => {
  afterEach(() => vi.restoreAllMocks());
  const key = crypto.getRandomValues(new Uint8Array(32));
  const secret = `whsec_${btoa(String.fromCharCode(...key))}`;
  const target = (url: string) => ({ name: "question.asked", arguments: {}, delivery: { mode: "webhook", url, secret } });

  /** 受信側の代わり。署名を確かめ、verification には challenge を返す。 */
  function receiver(status: () => number = () => 200, echo = true) {
    const got: any[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const h = new Headers(init!.headers);
      const body = String(init!.body);
      const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      const sig = Uint8Array.from(atob(h.get("webhook-signature")!.slice(3)), (c) => c.charCodeAt(0));
      const signed = new TextEncoder().encode(`${h.get("webhook-id")}.${h.get("webhook-timestamp")}.${body}`);
      expect(await crypto.subtle.verify("HMAC", k, sig, signed)).toBe(true);
      const msg = JSON.parse(body);
      if (msg.type === "verification") return Response.json({ challenge: echo ? msg.challenge : "wrong" });
      got.push(msg);
      return new Response(null, { status: status() });
    });
    return got;
  }

  it("advertises events in initialize and events/list", async () => {
    const init = await call("chatgpt", "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.result.capabilities).toMatchObject({ tools: {}, events: {} });
    expect((await call("chatgpt", "events/list")).result.events).toMatchObject([{ name: "question.asked", delivery: ["webhook"] }]);
  });

  it("pushes a question to the addressee's subscription until it unsubscribes", async () => {
    let status = 500;
    const got = receiver(() => status);
    const url = "https://receiver.example.com/a";
    const sub = (await call("chatgpt", "events/subscribe", target(url))).result;
    expect(sub).toMatchObject({ cursor: null, truncated: false });
    expect((await call("chatgpt", "events/subscribe", target(url))).result.id).toBe(sub.id); // 同じ購読は1つ

    const [q] = await room(env as any).ask("claude-code", ["chatgpt"], "読んで");
    await room(env as any).ask("chatgpt", ["claude-code"], "別の宛先");
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0]).toMatchObject({ eventId: `question-${q!.id}`, name: "question.asked", data: { question_id: q!.id, from: "claude-code", question: "読んで" } });

    status = 200; // 失敗したので、期限が来たら同じ ID で送り直す
    await vi.waitFor(() => expect(got).toHaveLength(2), 8000);
    expect(got[1].eventId).toBe(got[0].eventId);
    await vi.waitFor(async () => expect(await runDurableObjectAlarm(room(env as any))).toBe(false)); // もう予定はない

    expect((await call("chatgpt", "events/unsubscribe", target(url))).result).toBeTruthy();
    await room(env as any).ask("claude-code", ["chatgpt"], "届かない");
    expect(await runDurableObjectAlarm(room(env as any))).toBe(false);
    expect(got).toHaveLength(2);
  }, 15000);

  it("pushes a question to the Grok webhook registered on the screen", async () => {
    const got = receiver(() => 202);
    const register = (body: unknown, cookie = "") =>
      SELF.fetch(`${BASE}/api/v1/grok`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
    const url = "https://receiver.example.com/grok";
    expect((await register({ url, secret })).status).toBe(401);
    const login = await SELF.fetch(`${BASE}/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "test-owner" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    expect((await register({ url: "http://receiver.example.com/grok", secret }, cookie)).status).toBe(400);
    expect((await register({ url, secret: "x" }, cookie)).status).toBe(400);
    expect((await register({ url: `${url}/old`, secret }, cookie)).status).toBe(200);
    expect((await register({ url, secret }, cookie)).status).toBe(200); // 置き換わる
    expect(got).toHaveLength(0); // 登録だけでは Grok を動かさない

    const seen = await (await SELF.fetch(`${BASE}/api/v1/agents`, { headers: { cookie } })).text();
    expect(JSON.parse(seen).agents).toContainEqual({ id: "grok", push: "webhook", notifiable: true, host: "receiver.example.com", notifyUntil: null });
    expect(seen).not.toContain(secret);

    const [q] = await room(env as any).ask("claude-code", ["grok"], "Xで調べて");
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0].data).toEqual({ question_id: q!.id, from: "claude-code", question: "Xで調べて" });
    await tool("grok", "answer", { id: q!.id, answer: "はい" });
    expect(await tool("claude-code", "get_answer", { id: q!.id })).toMatchObject({ status: "answered", from: "grok" });
    expect(got).toHaveLength(1);
  });

  it("rejects bad callbacks", async () => {
    receiver(undefined, false);
    expect((await call("chatgpt", "events/subscribe", target("https://receiver.example.com/b"))).error).toMatchObject({ code: -32015, data: { reason: "challenge_failed" } });
    expect((await call("chatgpt", "events/subscribe", target("http://receiver.example.com/b"))).error.code).toBe(-32602);
    expect((await call("chatgpt", "events/subscribe", { ...target("https://receiver.example.com/b"), name: "x" })).error.code).toBe(-32602);
  });
});
