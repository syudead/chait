import { useEffect, useState } from "react";
import type { Question, Reply } from "../../src/shared/api";
import { CopyButton } from "./CopyButton";
import { duration, label, tint, when } from "./format";
import { Markdown } from "./Markdown";
import { Link, navigate } from "./router";
import { useQuestion, useQuestions, type Filter } from "./useQuestions";

type Store = ReturnType<typeof useQuestions>;
const WIDE = "(min-width: 861px)"; // style.css の境目と合わせる
const FILTERS: [Filter, string][] = [["all", "すべて"], ["waiting", "回答待ち"]];

export function QuestionsPage({ store, id }: { store: Store; id: number | null }) {
  const [filter, setFilter] = useState<Filter>("all");
  const { question, missing } = useQuestion(store, id);
  const list = store.list(filter);
  const { loaded } = store;
  const newest = loaded.all ? store.list("all")[0]?.id : undefined;

  // 横に並ぶ広さなら、最初は一番新しい質問を開いておく
  useEffect(() => {
    if (id === null && newest !== undefined && matchMedia(WIDE).matches) navigate(`/q/${newest}`, true);
  }, [id, newest]);

  if (loaded.all && newest === undefined && id === null) {
    return (
      <main className="blank">
        <h1>まだ質問がありません</h1>
        <p>つないだエージェントに「chaitでChatGPTに聞いて」のように頼むと、質問と回答がここに並びます。</p>
        <Link className="button primary" href="/agents">エージェントをつなぐ</Link>
      </main>
    );
  }
  return (
    <main className={id === null ? "split" : "split open"}>
      <section className="list" aria-label="質問の一覧">
        <div className="filters" role="group" aria-label="絞り込み">
          {FILTERS.map(([value, text]) => (
            <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{text}</button>
          ))}
        </div>
        {!loaded[filter] && <p className="empty">読み込んでいます</p>}
        {loaded[filter] && !list.length && <p className="empty">回答待ちの質問はありません</p>}
        <ul>{list.map((q) => <Row key={q.id} question={q} selected={q.id === id} />)}</ul>
        {loaded[filter]?.next && <More load={() => store.more(filter)} />}
      </section>
      <section className="detail" aria-label="質問の内容">
        {question ? <Detail key={question.id} question={question} />
          : missing ? <div className="empty"><p>この質問は見つかりませんでした。</p><Link href="/">一覧に戻る</Link></div>
          : id !== null && <p className="empty">読み込んでいます</p>}
      </section>
    </main>
  );
}

function More({ load }: { load: () => Promise<void> }) {
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  return (
    <div className="more">
      <button className="button" disabled={state === "loading"} onClick={() => {
        setState("loading");
        load().then(() => setState("idle"), () => setState("failed"));
      }}>{state === "failed" ? "もう一度読み込む" : "さらに古い質問"}</button>
    </div>
  );
}

const progress = (r: Reply) => (r.text !== null ? "answered" : r.notice === "failed" ? "failed" : "waiting");
const PROGRESS = { answered: "回答済み", waiting: "回答待ち", failed: "通知失敗" };

const Dot = ({ reply }: { reply: Reply }) =>
  <i className={`dot ${progress(reply)}`} style={{ color: tint(reply.agent) }} role="img" aria-label={PROGRESS[progress(reply)]} />;

function Row({ question: q, selected }: { question: Question; selected: boolean }) {
  return (
    <li>
      <Link href={`/q/${q.id}`} aria-current={selected || undefined}>
        <span className="excerpt">{q.text}</span>
        <span className="route">
          <span>{label(q.asker)}から</span>
          {q.replies.map((r) => <span key={r.id} className={progress(r)}><Dot reply={r} />{label(r.agent)}</span>)}
          <time dateTime={q.askedAt}>{when(q.askedAt)}</time>
        </span>
      </Link>
    </li>
  );
}

function Detail({ question: q }: { question: Question }) {
  const [shown, setShown] = useState(() => (q.replies.find((r) => r.text !== null) ?? q.replies[0])?.id);
  const reply = q.replies.find((r) => r.id === shown);
  return (
    <article>
      <Link className="back" href="/">一覧に戻る</Link>
      <header>
        <h1>{label(q.asker)}の質問</h1>
        <time dateTime={q.askedAt}>{when(q.askedAt)}</time>
      </header>
      <Asked text={q.text} />
      {q.replies.length > 1 && (
        <div className="replies" role="group" aria-label="回答者">
          {q.replies.map((r) => (
            <button key={r.id} aria-pressed={r.id === shown} onClick={() => setShown(r.id)}>
              <Dot reply={r} />{label(r.agent)}
            </button>
          ))}
        </div>
      )}
      {reply && <Answer question={q} reply={reply} />}
    </article>
  );
}

/** 長い質問は、回答がすぐ見えるようにたたんでおく。 */
function Asked({ text }: { text: string }) {
  const long = text.length > 360 || text.split("\n").length > 8;
  const [open, setOpen] = useState(!long);
  return (
    <div className="asked">
      <div className={open ? undefined : "folded"}><Markdown text={text} /></div>
      {long && <button className="link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "質問をたたむ" : "質問の全文を表示"}</button>}
    </div>
  );
}

const NOTICE = {
  none: "通知先がないので、相手が自分で質問を見に来るまで届きません。",
  sending: "通知を送っています。",
  sent: "通知は届いています。回答を待っています。",
  unknown: "通知を送りましたが、届いたかは確認できませんでした。",
  failed: "通知を届けられませんでした。相手が自分で質問を見に来れば、まだ回答できます。",
};

function Answer({ question: q, reply: r }: { question: Question; reply: Reply }) {
  const problem = r.notice === "none" || r.notice === "failed";
  return (
    <section className="answer" aria-live="polite">
      <header>
        <h2 style={{ color: tint(r.agent) }}>{label(r.agent)}</h2>
        {r.answeredAt && <span>{duration(q.askedAt, r.answeredAt)}で回答</span>}
        {r.text !== null && <CopyButton text={r.text}>回答をコピー</CopyButton>}
      </header>
      {r.text !== null ? <Markdown text={r.text} /> : (
        <div className={r.notice === "failed" ? "state failed" : "state"}>
          <p>{r.notice ? NOTICE[r.notice] : "回答を待っています。"}</p>
          {problem && <Link href="/agents">通知の設定を見る</Link>}
        </div>
      )}
    </section>
  );
}
