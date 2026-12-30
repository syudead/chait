import { signOut } from "./api";
import { AgentsPage } from "./Agents";
import { QuestionsPage } from "./Questions";
import { Link, usePath } from "./router";
import { useQuestions } from "./useQuestions";

export function App() {
  const path = usePath();
  const store = useQuestions();
  const agents = path === "/agents";
  const id = Number(path.match(/^\/q\/(\d+)$/)?.[1]) || null;
  return (
    <>
      <header className="bar">
        <Link className="brand" href="/">chait</Link>
        <nav>
          <Link href="/" aria-current={agents ? undefined : "page"}>質問</Link>
          <Link href="/agents" aria-current={agents ? "page" : undefined}>エージェント</Link>
        </nav>
        <span className="lost" role="status">{store.connection === "lost" && "再接続しています"}</span>
        <button className="link" onClick={() => void signOut().catch(() => {})}>サインアウト</button>
      </header>
      {agents ? <AgentsPage /> : <QuestionsPage store={store} id={id} />}
    </>
  );
}
