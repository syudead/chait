import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { SELF, env, runDurableObjectAlarm } from "cloudflare:test";
import { room } from "../src/workspace/room";
import { Handshake, concat, keyPair, type Cipher } from "../src/notify/muse/noise";
import { ControlReader, controlMessage, decode, encode, split } from "../src/notify/muse/wire";

const BASE = "http://localhost";
const pairing = { nodeId: "gadget-0a1b2c", sdkToken: "mgst_test", refreshToken: "hatch_refresh:r0" };

/** Muse の代わり。暗号の受ける側と、端末の登録・チャットの受け付けだけをする。 */
class FakeMuse {
  refresh = 0;
  revoked = false;
  asleep = false;
  chatStatus = 200;
  gone = new Set<string>();
  /** これが解決するまで /fetch_vms が返事をしない */
  stall: Promise<void> = Promise.resolve();
  webhooks: string[] = [];
  calls: string[] = [];
  chats: { message: string; session_id: string; device_id: string }[] = [];
  registered: any;

  fetch = async (input: any, init: any = {}): Promise<Response> => {
    const url = new URL(String(input));
    const auth = new Headers(init.headers).get("authorization");
    this.calls.push(url.pathname);
    if (url.pathname === "/device_token/refresh") {
      if (this.revoked || auth !== `Bearer hatch_refresh:r${this.refresh}`) return new Response(null, { status: 401 });
      expect(JSON.parse(init.body)).toEqual({ device_id: pairing.nodeId, sdk_token: pairing.sdkToken });
      this.refresh++;
      return Response.json({ payload: { access_token: `a${this.refresh}`, refresh_token: `r${this.refresh}` } });
    }
    if (url.host === "receiver.example.com") {
      this.webhooks.push(JSON.parse(init.body).data.question);
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/fetch_vms") {
      await this.stall;
      if (auth !== `Bearer a${this.refresh}`) return new Response(null, { status: 401 });
      return Response.json({ vm_list: [{ vm_id: "vm-other", vm_auth_token: "x" }, { vm_id: "vm-1", vm_auth_token: "v1", default: true }] });
    }
    if (url.pathname === "/vm/wake") {
      expect(JSON.parse(init.body)).toEqual({ vm_id: "vm-1" });
      this.asleep = false;
      return Response.json({});
    }
    if (url.pathname !== "/v1/noise") throw new Error(`unexpected request: ${url}`);
    expect([url.host, url.searchParams.get("vm_id"), auth]).toEqual(["hatch.metaaivm.com", "vm-1", "Bearer v1"]);
    if (this.asleep) return new Response(null, { status: 503 });
    const pair = new WebSocketPair();
    this.serve(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  };

  private serve(ws: WebSocket) {
    ws.binaryType = "arraybuffer";
    ws.accept();
    const queue: Uint8Array<ArrayBuffer>[] = [];
    let wake = () => {};
    ws.addEventListener("message", (e) => { queue.push(new Uint8Array(e.data as ArrayBuffer)); wake(); });
    const next = async () => {
      while (!queue.length) await new Promise<void>((r) => (wake = r));
      return queue.shift()!;
    };
    void this.run(ws, next);
  }

  private async run(ws: WebSocket, next: () => Promise<Uint8Array<ArrayBuffer>>) {
    const h = await Handshake.create();
    const re = await next();
    await h.mixHash(re);
    await h.open(new Uint8Array());
    const e = await keyPair();
    await h.mixHash(e.pub);
    await h.mixKey(e.pair, re);
    const s = await keyPair();
    const sealed = await h.seal(s.pub);
    await h.mixKey(s.pair, re);
    ws.send(concat(e.pub, sealed, await h.seal(new Uint8Array())));
    const last = await next();
    await h.mixKey(e.pair, await h.open(last.slice(0, 48)));
    await h.open(last.slice(48));
    const [rx, tx] = await h.split();

    const control = new ControlReader();
    for (;;) {
      const request = decode(decode(await rx.open(await next())).bytes(4));
      const frame = decode(request.bytes(2));
      const stream = Number(frame.int(1));
      const start = decode(frame.bytes(2));
      const path = new TextDecoder().decode(start.bytes(2));
      if (path === "/api/gadget/control") {
        expect(Number(request.int(1))).toBe(6);
        await this.reply(ws, tx, stream, [[1, 200]]);
      } else if (path === "/chat/stream") {
        const chat = JSON.parse(new TextDecoder().decode(start.bytes(4)));
        this.chats.push(chat);
        const status = this.gone.has(chat.session_id) ? 404 : this.chatStatus;
        await this.reply(ws, tx, stream, [[1, status], [3, new TextEncoder().encode('{"message_id":"m"}')], [4, true]]);
      }
      for (const m of control.push(decode(frame.bytes(4)).bytes(1))) {
        this.registered = m.params;
        const body = controlMessage({ type: "res", id: m.id, ok: true });
        // 途中で切れて届いても読めるか
        await this.reply(ws, tx, stream, [[1, body.slice(0, 5)]], 4);
        await this.reply(ws, tx, stream, [[1, body.slice(5)]], 4);
      }
    }
  }

  private async reply(ws: WebSocket, tx: Cipher, stream: number, value: Parameters<typeof encode>[0], kind = 3) {
    for (const part of split(encode([[1, encode([[1, stream], [kind, encode(value)]])]]))) ws.send(await tx.seal(part));
  }
}

async function pair(body: unknown = pairing) {
  const login = await SELF.fetch(`${BASE}/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "test-owner" }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  return SELF.fetch(`${BASE}/api/v1/muse`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
}

describe("muse", () => {
  let muse: FakeMuse;
  beforeEach(() => {
    muse = new FakeMuse();
    vi.spyOn(globalThis, "fetch").mockImplementation(muse.fetch as typeof fetch);
  });
  afterEach(() => vi.restoreAllMocks());
  const ask = (to: string, question = "読んで") => room(env as any).ask("chatgpt", [to], question);
  const alarm = () => runDurableObjectAlarm(room(env as any));

  it("needs the owner to pair", async () => {
    expect((await SELF.fetch(`${BASE}/api/v1/muse`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await pair({ nodeId: "x" })).status).toBe(400);
    muse.revoked = true;
    expect((await pair()).status).toBe(502);
    await ask("muse");
    expect(await alarm()).toBe(false); // 登録がなければ知らせない
  });

  it("tells Muse about a question without quoting it", async () => {
    expect(await (await pair()).json()).toEqual({ ok: true });
    const [q] = await ask("muse", "秘密の本文");
    await vi.waitFor(() => expect(muse.chats).toHaveLength(1));
    expect(muse.registered).toMatchObject({ node_id: pairing.nodeId, device_family: "gadget", commands_v2: {} });
    expect(muse.chats[0]).toMatchObject({ device_id: pairing.nodeId });
    expect(muse.chats[0]!.message).toContain(`#${q!.id}`);
    expect(muse.chats[0]!.message).not.toContain("秘密の本文");
    await vi.waitFor(async () => expect(await alarm()).toBe(false));

    await ask("claude-code"); // 他の相手への質問では知らせない
    expect(await alarm()).toBe(false);
    expect(muse.refresh).toBe(1); // トークンは使い回す
    expect(muse.chats).toHaveLength(1);
  });

  it("wakes a sleeping Muse and tries again", async () => {
    await pair();
    muse.asleep = true;
    await ask("muse");
    await vi.waitFor(() => expect(muse.calls).toContain("/vm/wake"));
    await vi.waitFor(() => expect(muse.chats).toHaveLength(1), 8000);
  }, 12000);

  it("moves to a new chat when the old one was deleted", async () => {
    await pair();
    await ask("muse");
    await vi.waitFor(() => expect(muse.chats).toHaveLength(1));
    muse.gone.add(muse.chats[0]!.session_id);
    await ask("muse");
    await vi.waitFor(() => expect(muse.chats).toHaveLength(3));
    expect(muse.chats[1]!.session_id).toBe(muse.chats[0]!.session_id);
    expect(muse.chats[2]!.session_id).not.toBe(muse.chats[0]!.session_id);
  });

  it("does not hold up other agents while Muse is slow", async () => {
    await pair();
    await room(env as any).subscribe({ id: "s", owner: "chatgpt", url: "https://receiver.example.com/", secret: `whsec_${btoa("k".repeat(32))}`, expiresAt: Date.now() + 60_000 });
    let release = () => {};
    muse.stall = new Promise((r) => (release = r));
    const before = muse.calls.length;
    await ask("muse");
    await vi.waitFor(() => expect(muse.calls.length).toBeGreaterThan(before));
    await room(env as any).ask("claude", ["chatgpt"], "待たされない");
    await vi.waitFor(() => expect(muse.webhooks).toEqual(["待たされない"]));
    await alarm(); // 送っている途中のものを重ねて送らない
    expect(muse.chats).toHaveLength(0);
    release();
    await vi.waitFor(async () => expect(await alarm()).toBe(false));
    expect(muse.chats).toHaveLength(1);
  });

  it("does not repeat a message that may have arrived", async () => {
    await pair();
    muse.chatStatus = 500;
    await ask("muse");
    await vi.waitFor(() => expect(muse.chats).toHaveLength(1));
    await vi.waitFor(async () => expect(await alarm()).toBe(false));
    expect(muse.chats).toHaveLength(1);
  });
});
