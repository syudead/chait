import { Balloon, Thinking } from "./Balloon";
import { Link } from "./router";
import { silent, utterances } from "./talk";
import { useNow, useQuestion, type TalkStore } from "./useTalk";

/** 質問1つと、その回答だけ。 */
export function Exchange({ talk, id }: { talk: TalkStore; id: number }) {
  const { question, missing } = useQuestion(talk, id);
  const now = useNow();
  return (
    <main className="room top">
      <p className="back"><Link href="/">みんなの会話に戻る</Link></p>
      {question ? (
        <>
          <ul className="talk">{utterances([question]).map((u) => <Balloon key={u.key} utterance={u} now={now} whole />)}</ul>
          <Thinking names={silent(question, now, "thinking")} />
        </>
      ) : <p className="note">{missing ? `${id}番の質問は見つかりませんでした。` : "読み込んでいます"}</p>}
    </main>
  );
}
