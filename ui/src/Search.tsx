import { useEffect, useState } from "react";
import type { Question } from "../../src/shared/api";
import { search } from "./api";
import { Line } from "./Balloon";
import { when } from "./format";
import { Link } from "./router";
import { plain, utterances } from "./talk";

const DELAY_MS = 250;
const BEFORE = 24;
const AFTER = 90;

const find = (text: string, words: string) => text.toLowerCase().indexOf(words.toLowerCase());

/** 見つかった言葉と、その前後。 */
function Excerpt({ text, words }: { text: string; words: string }) {
  const flat = plain(text);
  const at = find(flat, words);
  const start = Math.max(0, at - BEFORE);
  const end = Math.max(at, 0) + words.length + AFTER;
  const tail = end < flat.length ? "…" : "";
  if (at < 0) return <p className="excerpt">{flat.slice(0, end)}{tail}</p>;
  return <p className="excerpt">{start > 0 && "…"}{flat.slice(start, at)}<mark>{flat.slice(at, at + words.length)}</mark>{flat.slice(at + words.length, end)}{tail}</p>;
}

/** 質問と回答から言葉を探す。数字なら、その番号の質問も。 */
export function Search({ words, setWords }: { words: string; setWords: (words: string) => void }) {
  const [found, setFound] = useState<{ words: string; questions: Question[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const wanted = words.trim();
  useEffect(() => {
    setFailed(false);
    if (!wanted) return setFound(null);
    let stale = false;
    const timer = setTimeout(() => {
      search(wanted).then((questions) => { if (!stale) setFound({ words: wanted, questions }); }, () => { if (!stale) setFailed(true); });
    }, DELAY_MS);
    return () => { stale = true; clearTimeout(timer); };
  }, [wanted]);

  const hits = found?.questions.flatMap((q) => {
    const all = utterances([q]);
    const matching = all.filter((u) => find(u.text, found.words) >= 0);
    return matching.length ? matching : all.slice(0, 1); // 番号だけが合った質問
  });
  return (
    <main className="room top">
      <input className="input" type="search" aria-label="探す言葉か番号" placeholder="言葉か番号" value={words} onChange={(e) => setWords(e.target.value)} autoFocus />
      <div aria-live="polite">
        {failed && <p className="note">探せませんでした。もう一度試してください。</p>}
        {!failed && hits?.length === 0 && <p className="note">「{found!.words}」は見つかりませんでした。</p>}
      </div>
      {hits && (
        <ul className="talk">
          {hits.map((u) => (
            <Line key={u.key} by={u.by} side={u.reply ? "right" : "left"}>
              <Excerpt text={u.text} words={found!.words} />
              <p className="foot"><time dateTime={u.at}>{when(u.at)}</time><Link href={`/q/${u.question.id}`}>{u.question.id}番</Link></p>
            </Line>
          ))}
        </ul>
      )}
    </main>
  );
}
