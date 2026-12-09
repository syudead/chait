import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, errMsg, req } from "./api";
import { startLive, stopLive, useLiveStatus } from "./live";
import { TasksPage, ThreadPage, AgentsPage, EventsPage } from "./pages";

// ---- 極小ルーター ----
function usePath(): [string, (to: string) => void] {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const on = () => setPath(location.pathname);
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, []);
  const go = useCallback((to: string) => {
    if (to !== location.pathname) history.pushState(null, "", to);
    setPath(to.split("?")[0]);
    window.scrollTo(0, 0);
  }, []);
  return [path, go];
}

export function Link({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  return (
    <a
      href={to}
      className={className}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        navigate(to);
      }}
    >
      {children}
    </a>
  );
}
let navigate: (to: string) => void = () => {};

function Login({ onDone }: { onDone: () => void }) {
  const [token, setToken] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await req("POST", "/login", { token });
      onDone();
    } catch (e) {
      setErr(e instanceof ApiError && e.status === 401 ? "トークンが正しくありません" : errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="login card" onSubmit={submit}>
      <h1>chait</h1>
      <p className="muted">オーナートークンでログイン</p>
      <input type="password" autoFocus placeholder="OWNER_TOKEN" value={token} onChange={(e) => setToken(e.target.value)} />
      {err && <div className="error">{err}</div>}
      <button className="primary" disabled={busy || !token}>ログイン</button>
    </form>
  );
}

const STATUS_LABEL = { open: "接続中", connecting: "接続しています…", closed: "切断（再接続待ち）" } as const;

export function App() {
  const [path, go] = usePath();
  navigate = go;
  const [auth, setAuth] = useState<"checking" | "in" | "out">("checking");
  const live = useLiveStatus();

  useEffect(() => {
    api.agents().then(
      () => setAuth("in"),
      (e) => setAuth(e instanceof ApiError && (e.status === 401 || e.status === 403) ? "out" : "in"),
    );
  }, []);
  useEffect(() => {
    if (auth === "in") startLive();
    else stopLive();
    return stopLive;
  }, [auth]);

  if (auth === "checking") return <div className="center muted">読み込み中…</div>;
  if (auth === "out") return <Login onDone={() => setAuth("in")} />;

  const logout = async () => {
    try { await req("POST", "/logout", {}); } catch { /* ignore */ }
    setAuth("out");
  };

  const m = path.match(/^\/tasks\/([^/]+)$/);
  let page: ReactNode;
  if (m) page = <ThreadPage id={decodeURIComponent(m[1])} />;
  else if (path.startsWith("/agents")) page = <AgentsPage />;
  else if (path.startsWith("/events")) page = <EventsPage />;
  else page = <TasksPage />;

  const nav = (to: string, label: string, active: boolean) => (
    <Link to={to} className={active ? "active" : ""}>{label}</Link>
  );
  return (
    <>
      <header className="top">
        <strong className="brand">chait</strong>
        <nav>
          {nav("/", "タスク", path === "/" || path.startsWith("/tasks"))}
          {nav("/agents", "エージェント", path.startsWith("/agents"))}
          {nav("/events", "監査ログ", path.startsWith("/events"))}
        </nav>
        <span className={`dot ${live}`} title={STATUS_LABEL[live]} />
        <button className="link" onClick={logout}>ログアウト</button>
      </header>
      <main>{page}</main>
    </>
  );
}
