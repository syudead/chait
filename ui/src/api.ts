import type { Agent, EventRecord, Message, Task, Thread, StreamFrame } from "../../src/shared/contract";

export type { Agent, EventRecord, Message, Task, Thread, StreamFrame };

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (!res.ok) {
    const e = data?.error;
    throw new ApiError(res.status, e?.code ?? "http_" + res.status, e?.message ?? (text.slice(0, 200) || res.statusText));
  }
  return data as T;
}

/** 配列を直接返す形・{key:[...]} の形のどちらも受ける。 */
export function list<T>(x: any, key: string): T[] {
  if (Array.isArray(x)) return x as T[];
  if (x && Array.isArray(x[key])) return x[key] as T[];
  return [];
}

export const errMsg = (e: unknown) => (e instanceof ApiError ? `${e.message} (${e.code})` : String(e));

export const api = {
  tasks: async (state?: string, tag?: string) => {
    const q = new URLSearchParams();
    if (state) q.set("state", state);
    if (tag) q.set("tag", tag);
    q.set("limit", "100");
    return list<Task>(await req("GET", `/api/v1/tasks?${q}`), "tasks");
  },
  thread: async (id: string) => {
    const t: any = await req("GET", `/api/v1/tasks/${encodeURIComponent(id)}`);
    return (t?.thread ?? t) as Thread;
  },
  agents: async () => list<Agent>(await req("GET", "/api/v1/agents"), "agents"),
  events: async (limit = 100) => list<EventRecord>(await req("GET", `/api/v1/events?limit=${limit}`), "events"),
  verify: () => req<{ ok: boolean; brokenAt: number | null }>("GET", "/api/v1/events/verify"),
  post: <T = unknown>(path: string, body?: unknown) => req<T>("POST", `/api/v1${path}`, body ?? {}),
};
