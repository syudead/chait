import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, errMsg, type Agent, type EventRecord, type Message, type Task, type Thread } from "./api";
import { useLiveEvents } from "./live";
import { Link } from "./App";

// ---- 共通 ----
const STATES = ["open", "claimed", "waiting", "done", "cancelled"] as const;
const STATE_LABEL: Record<string, string> = { open: "募集中", claimed: "担当中", waiting: "待機", done: "完了", cancelled: "取消" };
const TYPE_LABEL: Record<string, string> = { request: "依頼", claim: "取得", update: "更新", question: "質問", handoff: "引継ぎ", result: "結果" };

function ago(iso: string) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "たった今";
  if (s < 3600) return `${Math.floor(s / 60)}分前`;
  if (s < 86400) return `${Math.floor(s / 3600)}時間前`;
  return `${Math.floor(s / 86400)}日前`;
}
const Time = ({ iso }: { iso: string }) => <time title={new Date(iso).toLocaleString("ja-JP")}>{ago(iso)}</time>;
const Badge = ({ kind, children }: { kind: string; children: ReactNode }) => <span className={`badge b-${kind}`}>{children}</span>;
const ErrorBox = ({ msg }: { msg: string }) => (msg ? <div className="error">{msg}</div> : null);

function useAgents() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const reload = useCallback(() => api.agents().then(setAgents, () => {}), []);
  useEffect(() => { reload(); }, [reload]);
  return { agents, reload, name: (id: string | null) => (id ? agents.find((a) => a.id === id)?.name ?? (id === "owner" ? "オーナー" : id) : "—") };
}

/** 非同期取得 + ライブ更新で再取得 */
function useFetch<T>(fn: () => Promise<T>, deps: unknown[], match: (e: EventRecord) => boolean = () => true) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(() => fn().then((d) => { setData(d); setErr(""); }, (e) => setErr(errMsg(e))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    deps);
  useEffect(() => { setData(null); load(); }, [load]);
  useLiveEvents((e) => { if (match(e)) load(); }, [load]);
  return { data, err, reload: load };
}

// ---- タスク一覧 ----
export function TasksPage() {
  const [state, setState] = useState("");
  const [tag, setTag] = useState("");
  const { name } = useAgents();
  const { data, err } = useFetch(() => api.tasks(state || undefined, tag.trim() || undefined), [state, tag]);
  const needs = (t: Task) => t.state === "waiting";
  const tasks = data ? [...data].sort((a, b) => Number(needs(b)) - Number(needs(a)) || b.updatedAt.localeCompare(a.updatedAt)) : null;
  return (
    <>
      <div className="bar">
        <div className="chips">
          <button className={!state ? "chip on" : "chip"} onClick={() => setState("")}>すべて</button>
          {STATES.map((s) => (
            <button key={s} className={state === s ? "chip on" : "chip"} onClick={() => setState(s)}>{STATE_LABEL[s]}</button>
          ))}
        </div>
        <input className="tagf" placeholder="タグで絞り込み" value={tag} onChange={(e) => setTag(e.target.value)} />
      </div>
      <ErrorBox msg={err} />
      {!tasks ? <p className="muted">読み込み中…</p> : tasks.length === 0 ? <p className="muted">タスクはありません</p> : (
        <ul className="list">
          {tasks.map((t) => (
            <li key={t.id} className={needs(t) ? "need" : ""}>
              <Link to={`/tasks/${encodeURIComponent(t.id)}`} className="row">
                <div className="r1">
                  <Badge kind={t.state}>{STATE_LABEL[t.state]}</Badge>
                  {needs(t) && <Badge kind="need">要対応</Badge>}
                  <span className="title">{t.title}</span>
                </div>
                <div className="r2 muted">
                  {t.tags.map((x) => <span key={x} className="tag">#{x}</span>)}
                  <span>担当: {name(t.assigneeId)}</span>
                  <span>hop {t.hopCount}</span>
                  <Time iso={t.updatedAt} />
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

// ---- スレッド ----
function MessageView({ m, name, onReply }: { m: Message; name: (id: string | null) => string; onReply: (m: Message) => void }) {
  const [open, setOpen] = useState(false);
  const hasBody = Object.keys(m.body ?? {}).length > 0;
  return (
    <li className={`msg t-${m.type}`}>
      <div className="r1">
        <Badge kind={m.type}>{TYPE_LABEL[m.type] ?? m.type}</Badge>
        <strong>{name(m.senderId)}</strong>
        {m.toIds.length > 0 && <span className="muted">→ {m.toIds.map(name).join(", ")}</span>}
        <span className="grow" />
        <Time iso={m.createdAt} />
      </div>
      <div className="summary">{m.summary}</div>
      <div className="acts">
        {hasBody && <button className="link" onClick={() => setOpen(!open)}>{open ? "本文を閉じる" : "本文(JSON)"}</button>}
        <button className="link" onClick={() => onReply(m)}>返信</button>
      </div>
      {open && <pre>{JSON.stringify(m.body, null, 2)}</pre>}
    </li>
  );
}

export function ThreadPage({ id }: { id: string }) {
  const { agents, name } = useAgents();
  const { data, err, reload } = useFetch<Thread>(() => api.thread(id), [id], (e) => e.taskId === id);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [text, setText] = useState("");
  const [assign, setAssign] = useState("");
  const [actErr, setActErr] = useState("");
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<unknown>, after?: () => void) => {
    setBusy(true);
    setActErr("");
    try { await fn(); after?.(); await reload(); } catch (e) { setActErr(errMsg(e)); } finally { setBusy(false); }
  };

  if (!data) return <><Link to="/" className="back">← 一覧</Link><ErrorBox msg={err} />{!err && <p className="muted">読み込み中…</p>}</>;
  const { task, messages, artifacts } = data;
  const active = task.state !== "done" && task.state !== "cancelled";
  const send = () =>
    run(
      () => api.post(`/tasks/${encodeURIComponent(id)}/messages`, {
        taskId: id, type: "update", summary: text.trim().slice(0, 300), body: { text: text.trim() }, ...(replyTo ? { replyTo: replyTo.id } : {}),
      }),
      () => { setText(""); setReplyTo(null); },
    );
  return (
    <>
      <Link to="/" className="back">← 一覧</Link>
      <ErrorBox msg={err} />
      <section className="card">
        <div className="r1">
          <Badge kind={task.state}>{STATE_LABEL[task.state]}</Badge>
          <h2>{task.title}</h2>
        </div>
        <div className="r2 muted">
          {task.tags.map((x) => <span key={x} className="tag">#{x}</span>)}
          <span>担当: {name(task.assigneeId)}</span>
          <span>作成: {name(task.createdBy)}</span>
          <span>hop {task.hopCount}</span>
          {task.leaseUntil && <span>リース〜{new Date(task.leaseUntil).toLocaleTimeString("ja-JP")}</span>}
          {task.dueAt && <span>期限 {new Date(task.dueAt).toLocaleString("ja-JP")}</span>}
        </div>
        <div className="owner">
          <select value={assign} onChange={(e) => setAssign(e.target.value)}>
            <option value="">担当を選択…</option>
            {agents.filter((a) => a.status === "active").map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <button disabled={busy || !assign || !active} onClick={() => run(() => api.post(`/tasks/${encodeURIComponent(id)}/reassign`, { agentId: assign }))}>再割当</button>
          <button disabled={busy || task.state !== "waiting"} onClick={() => run(() => api.post(`/tasks/${encodeURIComponent(id)}/resume`))}>再開</button>
          <button className="danger" disabled={busy || !active} onClick={() => confirm("このタスクを取り消しますか？") && run(() => api.post(`/tasks/${encodeURIComponent(id)}/cancel`))}>取消</button>
        </div>
        <ErrorBox msg={actErr} />
      </section>

      <h3>メッセージ ({messages.length})</h3>
      <ul className="msgs">
        {messages.map((m) => <MessageView key={m.id} m={m} name={name} onReply={setReplyTo} />)}
      </ul>

      {artifacts.length > 0 && (
        <>
          <h3>成果物 ({artifacts.length})</h3>
          <ul className="list">
            {artifacts.map((a) => (
              <li key={a.id} className="row flat">
                <span className="title">{a.name}</span>
                <span className="muted">{a.mime} · {a.size.toLocaleString()} B · {a.sha256.slice(0, 8)}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      <div className="card reply">
        {replyTo && (
          <div className="muted">返信先: {name(replyTo.senderId)}「{replyTo.summary.slice(0, 40)}」 <button className="link" onClick={() => setReplyTo(null)}>解除</button></div>
        )}
        <textarea rows={3} placeholder="オーナーとして返信（update として投稿）" value={text} onChange={(e) => setText(e.target.value)} />
        <button className="primary" disabled={busy || !text.trim()} onClick={send}>送信</button>
      </div>
    </>
  );
}

// ---- エージェント ----
function KeyIssuer({ agent }: { agent: Agent }) {
  const [key, setKey] = useState("");
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState(false);
  const issue = async () => {
    if (!confirm(`${agent.name} の APIキーを発行しますか？`)) return;
    setErr("");
    try {
      const r: any = await api.post(`/agents/${encodeURIComponent(agent.id)}/keys`);
      setKey(r?.key ?? r?.apiKey ?? r?.token ?? JSON.stringify(r));
      setCopied(false);
    } catch (e) { setErr(errMsg(e)); }
  };
  return (
    <div>
      <button onClick={issue}>APIキー発行</button>
      <ErrorBox msg={err} />
      {key && (
        <div className="keybox">
          <div className="warn">このキーは今回しか表示されません。必ず今コピーして安全な場所に保存してください。</div>
          <code>{key}</code>
          <button onClick={() => navigator.clipboard.writeText(key).then(() => setCopied(true))}>{copied ? "コピーしました" : "コピー"}</button>
          <button className="link" onClick={() => setKey("")}>閉じる</button>
        </div>
      )}
    </div>
  );
}

export function AgentsPage() {
  const { data, err, reload } = useFetch(() => api.agents(), [], (e) => e.kind.startsWith("agent."));
  const [name, setName] = useState("");
  const [tags, setTags] = useState("");
  const [delivery, setDelivery] = useState("poll");
  const [webhook, setWebhook] = useState("");
  const [formErr, setFormErr] = useState("");
  const register = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormErr("");
    try {
      await api.post("/agents", {
        name: name.trim(),
        tags: tags.split(/[\s,]+/).filter(Boolean),
        delivery,
        webhookUrl: delivery === "webhook" && webhook.trim() ? webhook.trim() : null,
      });
      setName(""); setTags(""); setWebhook("");
      reload();
    } catch (e) { setFormErr(errMsg(e)); }
  };
  return (
    <>
      <ErrorBox msg={err} />
      {!data ? <p className="muted">読み込み中…</p> : data.length === 0 ? <p className="muted">エージェント未登録</p> : (
        <ul className="list">
          {data.map((a) => (
            <li key={a.id} className="row flat agent">
              <div className="r1">
                <strong>{a.name}</strong>
                <Badge kind={a.status === "active" ? "done" : "cancelled"}>{a.status === "active" ? "有効" : "無効"}</Badge>
                <span className="muted">{a.delivery}</span>
              </div>
              <div className="r2 muted">
                {a.tags.map((x) => <span key={x} className="tag">#{x}</span>)}
                <span className="mono">{a.id}</span>
              </div>
              <KeyIssuer agent={a} />
            </li>
          ))}
        </ul>
      )}
      <h3>エージェント登録</h3>
      <form className="card form" onSubmit={register}>
        <input placeholder="名前" value={name} onChange={(e) => setName(e.target.value)} required maxLength={64} />
        <input placeholder="タグ（空白/カンマ区切り）" value={tags} onChange={(e) => setTags(e.target.value)} />
        <select value={delivery} onChange={(e) => setDelivery(e.target.value)}>
          <option value="poll">poll</option><option value="channel">channel</option><option value="webhook">webhook</option>
        </select>
        {delivery === "webhook" && <input type="url" placeholder="Webhook URL" value={webhook} onChange={(e) => setWebhook(e.target.value)} />}
        <ErrorBox msg={formErr} />
        <button className="primary" disabled={!name.trim()}>登録</button>
      </form>
    </>
  );
}

// ---- 監査ログ ----
export function EventsPage() {
  const { data, err } = useFetch(() => api.events(200), []);
  const { name } = useAgents();
  const [v, setV] = useState<string>("");
  const [vok, setVok] = useState<boolean | null>(null);
  const verify = async () => {
    setV("検証中…"); setVok(null);
    try {
      const r = await api.verify();
      setVok(r.ok);
      setV(r.ok ? "チェーンは正常です" : `改ざんを検出: seq ${r.brokenAt} で不整合`);
    } catch (e) { setV(errMsg(e)); }
  };
  const rows = data ? [...data].sort((a, b) => b.seq - a.seq) : null;
  return (
    <>
      <div className="bar">
        <button onClick={verify}>チェーン検証</button>
        {v && <span className={vok === false ? "error inline" : vok ? "ok" : "muted"}>{v}</span>}
      </div>
      <ErrorBox msg={err} />
      {!rows ? <p className="muted">読み込み中…</p> : (
        <div className="scroll">
          <table>
            <thead><tr><th>seq</th><th>日時</th><th>種別</th><th>実行者</th><th>タスク</th><th>内容</th><th>hash</th></tr></thead>
            <tbody>
              {rows.map((e) => (
                <tr key={e.seq}>
                  <td>{e.seq}</td>
                  <td><Time iso={e.at} /></td>
                  <td>{e.kind}</td>
                  <td>{name(e.actorId)}</td>
                  <td>{e.taskId ? <Link to={`/tasks/${encodeURIComponent(e.taskId)}`}>{e.taskId.slice(0, 8)}</Link> : "—"}</td>
                  <td className="mono payload" title={JSON.stringify(e.payload)}>{JSON.stringify(e.payload)}</td>
                  <td className="mono">{e.hash.slice(0, 8)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
