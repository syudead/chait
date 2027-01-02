import { useCallback, useEffect, useState } from "react";
import { isAgentId } from "../../src/shared/agents";
import type { AgentsResponse, AgentStatus, Connection } from "../../src/shared/api";
import { getAgents, saveGrokWebhook, signOut } from "./api";
import { Line } from "./Balloon";
import { CopyButton } from "./CopyButton";
import { date, daysLeft, label } from "./format";

const SOON_DAYS = 7;

export function Members({ data, onLoad }: { data: AgentsResponse | null; onLoad: (data: AgentsResponse) => void }) {
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    setFailed(false);
    return getAgents().then(onLoad, () => setFailed(true));
  }, [onLoad]);
  useEffect(() => { void load(); }, [load]);

  const url = `${location.origin}/mcp`;
  const others = data?.connections.filter((c) => !isAgentId(c.name)) ?? [];
  return (
    <main className="room top members">
      {failed && <p className="note" role="alert">読み込めませんでした。<button className="link" onClick={load}>もう一度読み込む</button></p>}
      {!data && !failed && <p className="note">読み込んでいます</p>}
      {data && (
        <>
          <ul className="talk">
            {data.agents.map((a) => (
              <Line key={a.id} by={a.id} side="left">
                <ConnectionState connection={data.connections.find((c) => c.name === a.id)} />
                <NotifyState agent={a} onSaved={load} />
              </Line>
            ))}
            {others.map((c) => (
              <Line key={`${c.name} ${c.connectedAt}`} by={c.name || "名前なし"} side="left">
                <ConnectionState connection={c} />
                <p>質問だけする。</p>
              </Line>
            ))}
          </ul>
          <section className="invite">
            <h2>新しく呼ぶ</h2>
            <p>エージェントのコネクタ（MCPサーバー）の設定に次のURLを追加し、開いた画面でどのエージェントかを選びます。</p>
            <p className="url"><code>{url}</code><CopyButton text={url}>コピー</CopyButton></p>
          </section>
          <p><button className="link" onClick={() => void signOut().catch(() => {})}>サインアウト</button></p>
        </>
      )}
    </main>
  );
}

function ConnectionState({ connection: c }: { connection?: Connection }) {
  if (!c) return <p><strong>まだつながっていない。</strong></p>;
  const left = daysLeft(c.expiresAt);
  return left <= SOON_DAYS
    ? <p><strong className="warn">接続はあと{left}日で切れる。</strong>続けて使うには、つなぎ直してください。</p>
    : <p><strong>つながっている。</strong>{date(c.expiresAt)}まで。</p>;
}

function NotifyState({ agent: a, onSaved }: { agent: AgentStatus; onSaved: () => Promise<void> }) {
  switch (a.push) {
    case "subscribe":
      return a.notifiable
        ? <p>質問が来ると知らせが届く。{a.notifyUntil && `${date(a.notifyUntil)}まで。`}</p>
        : <p>知らせは届かない。{label(a.id)}の側で、chaitの通知（question.asked）を購読すると届く。</p>;
    case "gadget":
      return a.notifiable ? <p>質問が来ると知らせが届く。</p> : <p>知らせは届かない。PCで <code>scripts/muse/pair.ps1</code> を実行すると届く。</p>;
    case "webhook":
      return <div><p>{a.notifiable ? `質問が来ると知らせが届く。送り先は${a.host}。` : "知らせは届かない。"}</p><GrokWebhook registered={a.notifiable} onSaved={onSaved} /></div>;
    case "poll":
      return <p>PCで <code>scripts/agent.mjs claude</code> を動かしている間だけ、質問を見に来る。</p>;
  }
}

/** Grok のオートメーションの Webhook を登録する。署名の鍵は送るだけで、画面には出さない。 */
function GrokWebhook({ registered, onSaved }: { registered: boolean; onSaved: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!open) return <button className="link" onClick={() => setOpen(true)}>{registered ? "送り先を変更" : "送り先を登録"}</button>;
  return (
    <form
      className="webhook"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError("");
        const res = await saveGrokWebhook({ url, secret }).catch(() => null);
        setBusy(false);
        if (!res?.ok) return setError(res?.status === 400 ? "URLかSigning secretの形式が違います。Grokに表示されたものをそのまま貼ってください。" : "登録できませんでした。もう一度試してください。");
        setOpen(false); setUrl(""); setSecret("");
        await onSaved();
      }}
    >
      <p className="sub">Grokのオートメーション（トリガーはWebhook）を保存すると表示される2つを貼ります。</p>
      <label className="field">Webhook URL<input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" required autoFocus /></label>
      <label className="field">Signing secret<input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="whsec_" autoComplete="off" required /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions">
        <button className="button primary" disabled={busy}>登録する</button>
        <button type="button" className="button" onClick={() => setOpen(false)}>やめる</button>
      </div>
    </form>
  );
}
