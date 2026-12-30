// 質問の読み込みと、WebSocket での更新。一覧と詳細は同じ items を見る。
import { useCallback, useEffect, useRef, useState } from "react";
import type { Question } from "../../src/shared/api";
import { getPage, getQuestion } from "./api";

export type Filter = "all" | "waiting";
/** どこまで古いほうを読んだか。next が null なら最後まで読んだ。 */
type Loaded = { next: number | null };

const RETRY_MS = 2000;
const answered = (q: Question) => q.replies.filter((r) => r.text !== null).length;
export const isWaiting = (q: Question) => answered(q) < q.replies.length;

/** 読み込み中に届いた変化を古い内容で上書きしないよう、回答の多いほうを残す。 */
function merge(items: Map<number, Question>, incoming: Question[]) {
  const next = new Map(items);
  for (const q of incoming) {
    const old = next.get(q.id);
    if (!old || answered(q) >= answered(old)) next.set(q.id, q);
  }
  return next;
}

export function useQuestions() {
  const [items, setItems] = useState<Map<number, Question>>(new Map());
  const [loaded, setLoaded] = useState<Partial<Record<Filter, Loaded>>>({});
  const [connection, setConnection] = useState<"first" | "live" | "lost">("first");
  /** つなぎ直すたびに増える。開いている質問を読み直すきっかけ。 */
  const [epoch, setEpoch] = useState(0);
  const add = useCallback((questions: Question[]) => setItems((cur) => merge(cur, questions)), []);

  useEffect(() => {
    let ws: WebSocket | undefined;
    let closed = false;
    let retry: number | undefined;
    const load = async () => {
      const [all, waiting] = await Promise.all([getPage(false), getPage(true)]);
      if (closed) return;
      add([...all.questions, ...waiting.questions]);
      setLoaded({ all: { next: all.next }, waiting: { next: waiting.next } });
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

  const list = (filter: Filter): Question[] => {
    const from = loaded[filter]?.next ?? 0; // まだ読んでいない範囲のものは、飛び飛びになるので出さない
    return [...items.values()].filter((q) => q.id >= from && (filter === "all" || isWaiting(q))).sort((a, b) => b.id - a.id);
  };

  const more = async (filter: Filter) => {
    const next = loaded[filter]?.next;
    if (!next) return;
    const page = await getPage(filter === "waiting", next);
    add(page.questions);
    setLoaded((cur) => ({ ...cur, [filter]: { next: page.next } }));
  };

  return { items, list, more, loaded, connection, epoch, add };
}

/** 一覧にまだない古い質問でも、URL から開けるようにする。 */
export function useQuestion({ items, epoch, add }: ReturnType<typeof useQuestions>, id: number | null) {
  const [missing, setMissing] = useState<number | null>(null);
  const known = useRef(items);
  known.current = items;
  useEffect(() => {
    if (id === null || epoch === 0) return;
    let stale = false;
    getQuestion(id).then((q) => add([q]), () => { if (!stale && !known.current.has(id)) setMissing(id); });
    return () => { stale = true; };
  }, [id, epoch, add]);
  return { question: id === null ? undefined : items.get(id), missing: id !== null && missing === id };
}
