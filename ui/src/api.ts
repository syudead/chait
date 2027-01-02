import type { AgentsResponse, Question, Talk } from "../../src/shared/api";

/** サインインが切れていたら、今の場所に戻ってこられるようにサインインへ移る。 */
export function toLogin(): never {
  location.assign(`/login?next=${encodeURIComponent(location.pathname)}`);
  throw new Error("signed out");
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(path, init);
  if (res.status === 401) toLogin();
  return res;
}

async function get<T>(path: string): Promise<T> {
  const res = await request(`/api/v1${path}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

export const getTalk = (before?: string) => get<Talk>(`/talk${before ? `?${new URLSearchParams({ before })}` : ""}`);
export const search = (q: string) => get<Question[]>(`/search?${new URLSearchParams({ q })}`);
export const getQuestion = (id: number) => get<Question>(`/questions/${id}`);
export const getAgents = () => get<AgentsResponse>("/agents");

export const saveGrokWebhook = (hook: { url: string; secret: string }) =>
  request("/api/v1/grok", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(hook) });

export async function signOut() {
  const res = await fetch("/logout", { method: "POST" });
  if (res.ok) location.assign("/login");
}
