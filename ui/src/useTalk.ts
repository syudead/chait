// 会話の読み込みと、WebSocket での更新。どの画面も同じ items を見る。
import { useCallback, useEffect, useRef, useState } from "react";
import type { Question, Talk } from "../../src/shared/api";
import { getQuestion, getTalk } from "./api";
import { navigate } from "./router";
import { utterances } from "./talk";

const RETRY_MS = 2000;
const answered = (q: Question) => q.replies.filter((r) => r.text !== null).length;

/** 読み込み中に届いた変化を古い内容で上書きしないよう、回答の多いほうを残す。 */
function merge(items: Map<number, Question>, incoming: Question[]) {
  const next = new Map(items);
  for (const q of incoming) {
    const old = next.get(q.id);
    if (!old || answered(q) >= answered(old)) next.set(q.id, q);
  }
  return next;
}

/** from: ここより後の発言はすべて読んである。null なら最初の発言まで。まだ読んでいなければ undefined。 */
type Loaded = { items: Map<number, Question>; from: string | null | undefined };

/** 一番新しいところを読んだ結果を足す。切れていた間の発言が多くて間が抜けるなら、古いほうは読み直しにする。 */
function addLatest({ items, from }: Loaded, latest: Talk): Loaded {
  const newest = utterances([...items.values()]).at(-1)?.at ?? "";
  const joined = from !== undefined && (latest.from === null || newest >= latest.from);
  return { items: merge(items, latest.questions), from: joined ? from : latest.from };
}

export function useTalk() {
  const [loaded, setLoaded] = useState<Loaded>({ items: new Map(), from: undefined });
  const [connection, setConnection] = useState<"first" | "live" | "lost">("first");
  /** つなぎ直すたびに増える。開いている質問を読み直すきっかけ。 */
  const [epoch, setEpoch] = useState(0);
  const add = useCallback((questions: Question[]) => setLoaded((cur) => ({ ...cur, items: merge(cur.items, questions) })), []);

  useEffect(() => {
    let ws: WebSocket | undefined;
    let closed = false;
    let retry: number | undefined;
    const load = async () => {
      const latest = await getTalk();
      if (closed) return;
      setLoaded((cur) => addLatest(cur, latest));
      setEpoch((n) => n + 1);
    };
    const again = () => {
      if (closed) return;
      setConnection("lost");
      retry = window.setTimeout(connect, RETRY_MS);
    };
    const connect = async () => {
      try {
        await load(); // サインインが要るかもここで分かる
      } catch {
        return again();
      }
      if (closed) return;
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/v1/stream`);
      ws.onmessage = (e) => add([JSON.parse(String(e.data)) as Question]);
      // つながるまでの間の変化を取りこぼさないよう、もう一度読む
      ws.onopen = () => load().then(() => { if (!closed) setConnection("live"); }, () => ws?.close());
      ws.onclose = again;
    };
    connect();
    return () => { closed = true; clearTimeout(retry); ws?.close(); };
  }, [add]);

  const { items, from } = loaded;
  /** さらに古い発言を読む。 */
  const older = useCallback(async () => {
    if (!from) return;
    const talk = await getTalk(from);
    setLoaded((cur) => (cur.from === from ? { items: merge(cur.items, talk.questions), from: talk.from } : cur));
  }, [from]);

  return { items, from, older, connection, epoch, add };
}
export type TalkStore = ReturnType<typeof useTalk>;

/** 古い質問でも番号から開けるようにする。前に使っていた番号なら、今の番号に移る。 */
export function useQuestion({ items, epoch, add }: TalkStore, id: number) {
  const [missing, setMissing] = useState(false);
  const known = useRef(items);
  known.current = items;
  useEffect(() => {
    if (epoch === 0) return;
    let stale = false;
    getQuestion(id).then((q) => {
      add([q]);
      if (!stale && q.id !== id) navigate(`/q/${q.id}`, true);
    }, () => { if (!stale && !known.current.has(id)) setMissing(true); });
    return () => { stale = true; };
  }, [id, epoch, add]);
  return { question: items.get(id), missing };
}

/** 「考え中」が古くなったら表示を変えられるよう、1分ごとに進む今の時刻。 */
export function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
