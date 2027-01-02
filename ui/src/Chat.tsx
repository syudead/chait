import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Balloon, Thinking } from "./Balloon";
import { Link } from "./router";
import { silent, utterances } from "./talk";
import { useNow, type TalkStore } from "./useTalk";

const NEAR_TOP = 600;
const NEAR_BOTTOM = 80;
/** 画面を移って戻ったときに、読んでいた場所から始める（下端からの距離）。 */
let left = 0;

export function Chat({ talk }: { talk: TalkStore }) {
  const { items, from, older } = talk;
  const now = useNow();
  const scroller = useRef<HTMLElement>(null);
  const said = from === undefined ? [] : utterances([...items.values()], from);
  const thinking = said.flatMap((u) => (u.reply ? [] : silent(u.question, now, "thinking")));
  const [failed, setFailed] = useState(false);
  const loading = useRef(false);

  const load = async () => {
    if (!from || loading.current) return;
    loading.current = true;
    setFailed(false);
    await older().catch(() => setFailed(true));
    loading.current = false;
  };

  // 発言の高さは、足されたあとや「全部読む」でも変わる。変わるたびに、下を追っている間は一番下に、
  // 読み返している間は見えている一番上の発言が動かないように合わせる。
  const talkList = useRef<HTMLUListElement>(null);
  const following = useRef(left <= NEAR_BOTTOM);
  const anchor = useRef<{ el: Element; top: number } | null>(null);
  const height = useRef(0);
  const top = (el: Element) => el.getBoundingClientRect().top;

  const remember = () => {
    const el = scroller.current!;
    left = el.scrollHeight - el.clientHeight - el.scrollTop;
    height.current = el.scrollHeight;
    const edge = top(el);
    const seen = [...talkList.current!.children].find((li) => li.getBoundingClientRect().bottom > edge);
    anchor.current = seen ? { el: seen, top: top(seen) } : null;
  };
  const settle = () => {
    const el = scroller.current;
    if (!el || !talkList.current) return;
    if (following.current) el.scrollTop = el.scrollHeight;
    else if (anchor.current) el.scrollTop += top(anchor.current.el) - anchor.current.top;
    else el.scrollTop = el.scrollHeight - el.clientHeight - left; // ほかの画面から戻ったとき
    remember();
  };
  const ready = said.length > 0;
  useLayoutEffect(() => {
    if (left <= NEAR_BOTTOM) following.current = true;
    settle();
  }, [said.length, thinking.length]);
  useLayoutEffect(() => {
    if (!ready) return;
    const observer = new ResizeObserver(settle);
    observer.observe(talkList.current!);
    observer.observe(scroller.current!);
    return () => observer.disconnect();
  }, [ready]);

  const onScroll = () => {
    // 高さが変わった直後のスクロールは、ResizeObserver より先に届く。覚え直すと、ずれたままになる
    if (scroller.current!.scrollHeight !== height.current) settle();
    else remember();
    if (scroller.current!.scrollTop < NEAR_TOP && !failed) void load();
  };
  /** 触ったら、いったん下を追うのをやめる。「全部読む」で開いた文章の頭が流れていかないように。 */
  const touched = () => { following.current = false; };
  // 1回分が画面より短ければ、スクロールできないので続けて読む
  useEffect(() => {
    const el = scroller.current;
    if (el && from && el.scrollHeight <= el.clientHeight + NEAR_TOP) void load();
  }, [from]);

  if (from === undefined) return <main className="room"><p className="note">{talk.connection === "lost" ? "つながりません。つなぎ直しています。" : "読み込んでいます"}</p></main>;
  if (!said.length) {
    return (
      <main className="room">
        <div className="note">
          <h1>まだ誰も話していません</h1>
          <p>つないだエージェントに「chaitでChatGPTに聞いて」のように頼むと、ここで話し始めます。</p>
          <Link className="button" href="/members">参加者を見る</Link>
        </div>
      </main>
    );
  }
  return (
    <main className="room" ref={scroller} onScroll={onScroll} onPointerDown={touched} onKeyDown={touched} onWheel={touched}>
      {failed && <p className="note">古い発言を読み込めませんでした。<button className="link" onClick={() => void load()}>もう一度読み込む</button></p>}
      <ul className="talk" ref={talkList}>
        {said.map((u, i) => <Balloon key={u.key} utterance={u} now={now} away={said[i - 1]?.question.id !== u.question.id} />)}
      </ul>
      <Thinking names={thinking} />
    </main>
  );
}
