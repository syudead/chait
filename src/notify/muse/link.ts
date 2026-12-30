// Muse につなぎ、端末として登録してから、チャットに1通送る。
// 手順は Muse Gadget SDK（Apache-2.0）の linux/src/musegadget/link_client.py に合わせる。
import { connectNoise } from "./noise";
import { ControlReader, Receiver, bodyChunk, controlMessage, request, split, type Service } from "./wire";

const CONTROL = 1;
const CHAT = 2;
const TIMEOUT_MS = 40_000;

/**
 * sent: 届いた。not_sent: 送る前に失敗した。unknown: 送ったが、受け取られたか分からない。
 * no_chat: 送り先のチャットが消されている。unpaired: Muse アプリで端末が削除された。
 */
export type Outcome = "sent" | "not_sent" | "unknown" | "no_chat" | "unpaired";

/** 届いたものを順に1つずつ取り出せるようにする。 */
function inbox(socket: WebSocket, signal: AbortSignal) {
  const queue: Uint8Array<ArrayBuffer>[] = [];
  let ended = false;
  let wake = () => {};
  const end = () => { ended = true; wake(); };
  socket.binaryType = "arraybuffer";
  socket.addEventListener("message", (e: MessageEvent) => {
    if (!(e.data instanceof ArrayBuffer)) return end();
    queue.push(new Uint8Array(e.data));
    wake();
  });
  socket.addEventListener("close", end);
  socket.addEventListener("error", end);
  signal.addEventListener("abort", end);
  return async () => {
    while (!queue.length) {
      if (ended || signal.aborted) throw new Error(signal.aborted ? "Muse did not reply in time" : "Muse closed the connection");
      await new Promise<void>((r) => (wake = r));
    }
    return queue.shift()!;
  };
}

export async function postChat(socket: WebSocket, nodeId: string, chatId: string, message: string): Promise<Outcome> {
  let failed: Outcome = "not_sent";
  try {
    const receive = inbox(socket, AbortSignal.timeout(TIMEOUT_MS));
    const { tx, rx } = await connectNoise((d) => socket.send(d), receive);
    const send = async (envelope: Uint8Array) => {
      for (const part of split(envelope)) socket.send(await tx.seal(part));
    };
    const headers = () => ({ "x-request-id": crypto.randomUUID(), "x-app-id": "musegadget" });
    const gadget: Service = "gadget";

    const registerId = crypto.randomUUID();
    await send(request(gadget, CONTROL, "/api/gadget/control", {}, undefined, false));
    await send(bodyChunk(gadget, CONTROL, controlMessage({
      type: "req",
      id: registerId,
      method: "link.register",
      params: {
        node_id: nodeId, display_name: "chait", platform: "linux", version: "1.0.0", device_family: "gadget",
        model_id: "chait", metadata: { model_name: "chait" }, is_wakeup_supported: false,
        commands_v2: {}, // Muse から chait に命令できることは何もない
      },
    })));

    const frames = new Receiver();
    const control = new ControlReader();
    let status: number | undefined;
    for (;;) {
      const frame = frames.push(await rx.open(await receive()));
      if (!frame) continue;
      if (frame.stream === CONTROL) {
        if (frame.reset || frame.end || (frame.status !== undefined && frame.status >= 300)) throw new Error("Muse refused the gadget connection");
        for (const m of control.push(frame.body)) {
          if (m.event === "link.unpaired" || m.event === "node.unpaired") return "unpaired";
          if (m.id !== registerId || m.method !== undefined) continue;
          if (m.error || m.ok === false) throw new Error("Muse refused to register the gadget");
          const body = JSON.stringify({ message, output_modality: "text", device_id: nodeId, session_id: chatId });
          await send(request("daemon", CHAT, "/chat/stream", { "Content-Type": "application/json", ...headers() }, new TextEncoder().encode(body)));
          failed = "unknown"; // ここから先は届いているかもしれないので、送り直さない
        }
      } else if (frame.stream === CHAT) {
        if (frame.reset) throw new Error("Muse cancelled the message");
        status ??= frame.status;
        if (status === undefined) throw new Error("Muse sent a reply without a status");
        if (status === 404) return "no_chat";
        if (status === 429) return "not_sent";
        if (status >= 300) throw new Error(`Muse answered HTTP ${status}`);
        if (frame.end) return "sent";
      }
    }
  } catch (e) {
    console.error(`muse: ${(e as Error).message}`);
    return failed;
  } finally {
    try { socket.close(1000); } catch { /* 閉じ済み */ }
  }
}
