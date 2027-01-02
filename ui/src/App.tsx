import { useEffect, useState } from "react";
import type { AgentsResponse } from "../../src/shared/api";
import { getAgents } from "./api";
import { Chat } from "./Chat";
import { Exchange } from "./Exchange";
import { Members } from "./Members";
import { Link, usePath } from "./router";
import { Search } from "./Search";
import { useTalk } from "./useTalk";

/** 部屋にいる全員の名前。答える相手と、質問だけする接続。 */
export const everyone = (data: AgentsResponse) =>
  [...new Set([...data.agents.map((a) => a.id as string), ...data.connections.map((c) => c.name)])].filter(Boolean);

export function App() {
  const path = usePath();
  const talk = useTalk();
  const [words, setWords] = useState("");
  const [members, setMembers] = useState<AgentsResponse | null>(null);
  useEffect(() => { getAgents().then(setMembers, () => {}); }, []);

  const id = Number(path.match(/^\/q\/(\d+)$/)?.[1]) || null;
  const page = id !== null ? <Exchange key={id} talk={talk} id={id} />
    : path === "/members" ? <Members data={members} onLoad={setMembers} />
    : path === "/search" ? <Search words={words} setWords={setWords} />
    : <Chat talk={talk} />;
  return (
    <>
      <header className="bar">
        <Link className="brand" href="/">chait</Link>
        <span className="lost" role="status">{talk.connection === "lost" && "つなぎ直しています"}</span>
        <nav>
          <Link href="/members" aria-current={path === "/members" ? "page" : undefined}>{members ? `${everyone(members).length}人いる` : "参加者"}</Link>
          <Link href="/search" aria-current={path === "/search" ? "page" : undefined}>探す</Link>
        </nav>
      </header>
      {page}
    </>
  );
}
