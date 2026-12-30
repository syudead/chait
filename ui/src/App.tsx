import { useEffect, useState } from "react";
import type { Question } from "../../src/shared/env";

/** 同じ質問は後のものを残し、新しい順に並べる。 */
const merged = (...lists: Question[][]) =>
  [...new Map(lists.flat().map((q) => [q.id, q])).values()].sort((a, b) => b.id - a.id);

export function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [items, setItems] = useState<Question[]>([]);
  const signedOut = authed === false;

  useEffect(() => {
    if (signedOut) return;
    let ws: WebSocket | undefined;
    let closed = false;
    let retry: number | undefined;
    const load = async () => {
      const r = await fetch("/api/v1/questions").catch(() => null);
      if (closed) return false;
      if (r?.status === 401) { closed = true; setAuthed(false); return false; }
      if (!r?.ok) return false;
      const { questions } = (await r.json()) as { questions: Question[] };
      if (closed) return false;
      // 読み込み中に届いた変化のほうが新しい
      setItems((cur) => merged(questions, cur.filter((q) => q.answer !== null || !questions.some((n) => n.id === q.id))));
      setAuthed(true);
      return true;
    };
    const connect = async () => {
      const ok = await load().catch(() => false); // ログインが要るかもここで分かる
      if (closed) return;
      if (!ok) { retry = window.setTimeout(connect, 2000); return; }
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/v1/stream`);
      ws.onmessage = (e) => { const q = JSON.parse(String(e.data)) as Question; setItems((cur) => merged(cur, [q])); };
      // つながるまでの間の変化を取りこぼさないよう、もう一度読む
      ws.onopen = async () => { if (!(await load().catch(() => false))) ws?.close(); };
      ws.onclose = () => { if (!closed) retry = window.setTimeout(connect, 2000); };
    };
    connect();
    return () => { closed = true; clearTimeout(retry); ws?.close(); };
  }, [signedOut]);

  if (signedOut) return <Login onDone={() => setAuthed(null)} />;
  return (
    <main>
      {authed && <button className="logout" onClick={async () => { if ((await fetch("/logout", { method: "POST" }).catch(() => null))?.ok) { setItems([]); setAuthed(false); } }}>ログアウト</button>}
      {authed && <GrokWebhook />}
      {items.length === 0 && <p className="meta">{authed ? "まだ質問はありません" : "読み込み中"}</p>}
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

/** Grok のオートメーションの Webhook を登録する。署名の鍵は送るだけで、画面には出さない。 */
function GrokWebhook() {
  const [registered, setRegistered] = useState<boolean | null>(null);
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    fetch("/api/v1/subscriptions").then(async (r) => {
      if (!r.ok) return;
      const { subscriptions } = (await r.json()) as { subscriptions: { owner: string }[] };
      setRegistered(subscriptions.some((s) => s.owner === "grok"));
    }).catch(() => {});
  }, []);
  return (
    <details className="grok">
      <summary>Grokへの通知{registered !== null && `（${registered ? "登録済み" : "未登録"}）`}</summary>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setErr("");
          const r = await fetch("/api/v1/grok", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url, secret }) }).catch(() => null);
          if (r?.ok) { setRegistered(true); setUrl(""); setSecret(""); }
          else setErr(r?.status === 400 ? "URLかSigning secretの形式が違います" : "登録できませんでした");
        }}
      >
        <label>Webhook URL <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" required /></label>
        <label>Signing secret <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="whsec_" autoComplete="off" required /></label>
        <button>{registered ? "登録し直す" : "登録する"}</button>
        {err && <p className="err">{err}</p>}
      </form>
    </details>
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
        const r = await fetch("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) }).catch(() => null);
        if (r?.ok) onDone();
        else if (r?.status === 401) setErr("トークンが違います");
        else if (r?.status === 429) setErr("試行が多すぎます。1分ほど待ってください");
        else setErr("サーバーにつながりません");
      }}
    >
      <h1>chait</h1>
      <input type="password" placeholder="Owner token" value={token} onChange={(e) => setToken(e.target.value)} autoFocus />
      <button>ログイン</button>
      {err && <p className="err">{err}</p>}
    </form>
  );
}
