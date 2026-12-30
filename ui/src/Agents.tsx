import { useCallback, useEffect, useState } from "react";
import { isAgentId } from "../../src/shared/agents";
import type { AgentsResponse, AgentStatus, Connection } from "../../src/shared/api";
import { getAgents, saveGrokWebhook } from "./api";
import { CopyButton } from "./CopyButton";
import { date, daysLeft, label, tint } from "./format";

const SOON_DAYS = 7;

export function AgentsPage() {
  const [data, setData] = useState<AgentsResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    setFailed(false);
    return getAgents().then(setData, () => setFailed(true));
  }, []);
  useEffect(() => { void load(); }, [load]);

  const url = `${location.origin}/mcp`;
  const others = data?.connections.filter((c) => !isAgentId(c.name)) ?? [];
  return (
    <main className="agents">
      <h1>エージェント</h1>
      {failed && <p className="error" role="alert">読み込めませんでした。<button className="link" onClick={load}>もう一度読み込む</button></p>}
      {!data && !failed && <p className="empty">読み込んでいます</p>}
      {data && (
        <>
          <section>
            <h2>質問に答える相手</h2>
            <ul className="table-rows">
              <li className="head" aria-hidden="true"><span>名前</span><span>chaitへの接続</span><span>質問が来たときの通知</span></li>
              {data.agents.map((a) => (
                <li key={a.id}>
                  <strong style={{ color: tint(a.id) }}>{label(a.id)}</strong>
                  <ConnectionState connection={data.connections.find((c) => c.name === a.id)} />
                  <NotifyState agent={a} onSaved={load} />
                </li>
              ))}
            </ul>
          </section>
          {others.length > 0 && (
            <section>
              <h2>質問だけする接続</h2>
              <ul className="table-rows">
                {others.map((c) => (
                  <li key={`${c.name} ${c.connectedAt}`}>
                    <strong style={{ color: tint(c.name) }}>{c.name || "名前なし"}</strong>
                    <ConnectionState connection={c} />
                    <span className="sub">{c.app && c.app.toLowerCase() !== c.name ? `アプリ: ${c.app}` : ""}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <section className="connect">
            <h2>新しくつなぐ</h2>
            <p>エージェントのコネクタ（MCPサーバー）の設定に、次のURLを追加します。許可の画面が開いたら、どのエージェントかを選んでください。</p>
            <p className="url"><code>{url}</code><CopyButton text={url}>コピー</CopyButton></p>
          </section>
        </>
      )}
    </main>
  );
}

const State = ({ kind, children }: { kind: "on" | "off" | "warn"; children: string }) => <span className={`badge ${kind}`}>{children}</span>;

function ConnectionState({ connection: c }: { connection?: Connection }) {
  if (!c) return <div><State kind="off">未接続</State></div>;
  const left = daysLeft(c.expiresAt);
  const soon = left <= SOON_DAYS;
  return (
    <div>
      <State kind={soon ? "warn" : "on"}>{soon ? `あと${left}日` : "接続済み"}</State>
      <p className="sub">{date(c.expiresAt)}まで{soon && "。続けて使うには、つなぎ直してください"}</p>
    </div>
  );
}

function NotifyState({ agent: a, onSaved }: { agent: AgentStatus; onSaved: () => Promise<void> }) {
  const on = <State kind="on">通知を登録済み</State>;
  const off = <State kind="off">通知は未登録</State>;
  switch (a.push) {
    case "subscribe":
      return a.notifiable
        ? <div>{on}{a.notifyUntil && <p className="sub">{date(a.notifyUntil)}まで購読中</p>}</div>
        : <div>{off}<p className="sub">{label(a.id)}の側で、chaitの通知（question.asked）を購読すると届きます。</p></div>;
    case "gadget":
      return a.notifiable
        ? <div>{on}<p className="sub">chaitを端末として登録済み</p></div>
        : <div>{off}<p className="sub">PCで <code>scripts/muse/pair.ps1</code> を実行して登録します。</p></div>;
    case "webhook":
      return <div>{a.notifiable ? on : off}{a.host && <p className="sub">送り先: {a.host}</p>}<GrokWebhook registered={a.notifiable} onSaved={onSaved} /></div>;
    case "poll":
      return <div><State kind="off">通知なし</State><p className="sub">PCで <code>scripts/agent.mjs claude</code> を動かしている間は、質問を自分で見に来て答えます。</p></div>;
  }
}

/** Grok のオートメーションの Webhook を登録する。署名の鍵は送るだけで、画面には出さない。 */
function GrokWebhook({ registered, onSaved }: { registered: boolean; onSaved: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!open) return <button className="link register" onClick={() => setOpen(true)}>{registered ? "送り先を変更" : "送り先を登録"}</button>;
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
