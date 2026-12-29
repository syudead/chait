import { useEffect, useState } from "react";
import type { Question } from "../../src/shared/env";

export function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [items, setItems] = useState<Question[]>([]);

  useEffect(() => {
    if (authed === false) return;
    let ws: WebSocket | undefined;
    let closed = false;
    let retry: number | undefined;
    const merge = (list: Question[]) =>
      setItems((cur) => [...new Map([...cur, ...list].map((q) => [q.id, q])).values()].sort((a, b) => b.id - a.id));
    const connect = async () => {
      const r = await fetch("/api/v1/questions").catch(() => null);
      if (closed) return;
      if (r?.status === 401) { setAuthed(false); return; }
      if (!r?.ok) { retry = window.setTimeout(connect, 2000); return; }
      setAuthed(true);
      merge(((await r.json()) as { questions: Question[] }).questions);
      if (closed) return;
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/v1/stream`);
      ws.onmessage = (e) => merge([JSON.parse(String(e.data)) as Question]);
      ws.onclose = () => { if (!closed) retry = window.setTimeout(connect, 2000); };
    };
    connect();
    return () => { closed = true; clearTimeout(retry); ws?.close(); };
  }, [authed === false]);

  if (authed === false) return <Login onDone={() => setAuthed(null)} />;
  return (
    <main>
      {items.length === 0 && <p className="meta">まだ質問はありません</p>}
      {items.map((q) => (
        <article key={q.id}>
          <div className="meta"><b>{q.asker}</b> → <b>{q.answerer}</b> <time>{new Date(q.askedAt).toLocaleString()}</time></div>
          <div className="text">{q.question}</div>
          <div className="answer">
            <div className="meta"><b>{q.answerer}</b> {q.answeredAt ? <time>{new Date(q.answeredAt).toLocaleString()}</time> : "回答待ち"}</div>
            {q.answer && <div className="text">{q.answer}</div>}
          </div>
        </article>
      ))}
    </main>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [token, setToken] = useState("");
  const [err, setErr] = useState("");
  return (
    <form
      className="login"
      onSubmit={async (e) => {
        e.preventDefault();
        const r = await fetch("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
        r.ok ? onDone() : setErr("トークンが違います");
      }}
    >
      <h1>chait</h1>
      <input type="password" placeholder="Owner token" value={token} onChange={(e) => setToken(e.target.value)} autoFocus />
      <button>ログイン</button>
      {err && <p className="err">{err}</p>}
    </form>
  );
}
