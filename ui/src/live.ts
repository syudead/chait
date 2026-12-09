import { useEffect, useState } from "react";
import type { StreamFrame, EventRecord } from "./api";

type Status = "connecting" | "open" | "closed";
const frameSubs = new Set<(e: EventRecord) => void>();
const statusSubs = new Set<(s: Status) => void>();
let status: Status = "closed";
let lastSeq = 0;
let ws: WebSocket | null = null;
let timer: number | undefined;
let attempt = 0;
let started = false;

function setStatus(s: Status) {
  status = s;
  statusSubs.forEach((f) => f(s));
}

function connect() {
  setStatus("connecting");
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const sock = new WebSocket(`${proto}//${location.host}/api/v1/stream?after=${lastSeq}`);
  ws = sock;
  sock.onopen = () => { attempt = 0; setStatus("open"); };
  sock.onmessage = (m) => {
    let f: StreamFrame;
    try { f = JSON.parse(String(m.data)); } catch { return; }
    if (f.type === "ready") { lastSeq = Math.max(lastSeq, f.lastSeq); return; }
    if (f.type === "event") {
      lastSeq = Math.max(lastSeq, f.event.seq);
      frameSubs.forEach((fn) => fn(f.event));
    }
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    setStatus("closed");
    const delay = Math.min(15000, 500 * 2 ** attempt++) + Math.random() * 300;
    timer = window.setTimeout(connect, delay);
  };
  sock.onerror = () => sock.close();
}

export function startLive() {
  if (started) return;
  started = true;
  connect();
}
export function stopLive() {
  started = false;
  clearTimeout(timer);
  const s = ws;
  ws = null;
  s?.close();
  lastSeq = 0;
  setStatus("closed");
}

export function useLiveStatus(): Status {
  const [s, set] = useState<Status>(status);
  useEffect(() => { statusSubs.add(set); set(status); return () => { statusSubs.delete(set); }; }, []);
  return s;
}

/** イベント受信時に（デバウンスして）コールバックを呼ぶ。 */
export function useLiveEvents(cb: (e: EventRecord) => void, deps: unknown[] = []) {
  useEffect(() => {
    let pending: EventRecord | null = null;
    let t: number | undefined;
    const fn = (e: EventRecord) => {
      pending = e;
      clearTimeout(t);
      t = window.setTimeout(() => pending && cb(pending), 150);
    };
    frameSubs.add(fn);
    return () => { frameSubs.delete(fn); clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
