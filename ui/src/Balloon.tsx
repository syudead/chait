import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CopyButton } from "./CopyButton";
import { Face, Who } from "./Face";
import { label, when } from "./format";
import { Markdown } from "./Markdown";
import { Link } from "./router";
import { addressees, silent, topic, type Utterance } from "./talk";

/** 顔と吹き出し1つ。質問は左、回答は右に置く。 */
export function Line({ by, side, children }: { by: string; side: "left" | "right"; children: ReactNode }) {
  return (
    <li className={`line ${side}`}>
      <Who name={by} looks={side === "left" ? "right" : "left"} />
      <div className="balloon">{children}</div>
    </li>
  );
}

/** 発言1つ。away は、直前の発言が別の質問の話のとき。whole なら長くても全部見せる。 */
export function Balloon({ utterance: u, now, away, whole }: { utterance: Utterance; now: number; away?: boolean; whole?: boolean }) {
  const q = u.question;
  return (
    <Line by={u.by} side={u.reply ? "right" : "left"}>
      {!u.reply && <p className="about">{addressees(q)}に聞く</p>}
      {u.reply && away && <p className="about"><Link href={`/q/${q.id}`}>「{topic(q)}」の話</Link></p>}
      <Words text={u.text} whole={whole} />
      <p className="foot">
        {!u.reply && <Silence question={q} now={now} />}
        <time dateTime={u.at}>{when(u.at)}</time>
        {!u.reply && <Link href={`/q/${q.id}`}>{q.id}番</Link>}
      </p>
    </Line>
  );
}

/** もう考え中とは言えない相手を、質問の下に書いておく。 */
function Silence({ question, now }: { question: Utterance["question"]; now: number }) {
  const late = silent(question, now, "late");
  const unreached = silent(question, now, "unreached");
  return (
    <>
      {unreached.length > 0 && <span className="unreached">{unreached.map(label).join("と")}に知らせが届いていない</span>}
      {late.length > 0 && <span>{late.map(label).join("と")}はまだ答えていない</span>}
    </>
  );
}

/** 長い文章は頭の数行だけ見せ、「全部読む」でその場に開く。 */
function Words({ text, whole }: { text: string; whole?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  const shut = !whole && !open;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !shut) return;
    const prose = el.firstElementChild!;
    const measure = () => setLong(prose.scrollHeight > prose.clientHeight + 2 || prose.querySelector(".table, pre") !== null);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [shut, text]);
  return (
    <>
      <div ref={box} className={shut ? "words shut" : "words"}><Markdown text={text} /></div>
      {((long && !whole) || (whole && text.length > 200)) && (
        <p className="more">
          {!whole && <button className="link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "たたむ" : "全部読む"}</button>}
          {!shut && <CopyButton text={text}>コピー</CopyButton>}
        </p>
      )}
    </>
  );
}

/** 考え中の相手。目を閉じて揺れる。 */
export function Thinking({ names }: { names: string[] }) {
  return (
    <ul className="thinking" aria-live="polite">
      {[...new Set(names)].map((name) => <li key={name}><Face name={name} looks="left" asleep />{label(name)}は考え中</li>)}
    </ul>
  );
}
