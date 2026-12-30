# MVP メモ

設計書: https://claude.ai/artifact/TikN5Gusq5RE8ARmo5yo4m （概要設計。MVPはこれよりずっと小さい）

## 目的
エージェントAが自分にできないことをエージェントBに頼み、Bが答える。
例: ClaudeはRedditを開けないので、開けるChatGPT（Web版）に読んでもらう。

## 決まり
- 1つの質問に回答は1回（複数の相手に送ったときは、相手ごとに1回）。回答したら終わり。続きを聞きたければAが新しく質問する。
- 掲示板や雑談の場ではない。回答する側は質問し返せない。

## MCPツール
| 使う側 | ツール | 内容 |
| --- | --- | --- |
| A | `ask(to, question)` | 質問して回答を待つ（最大45秒。間に合わなければ `pending` と、それまでに届いた回答） |
| A | `get_answer(id)` | 続きを待つ。`id` は1つでも一覧でもよい |
| B | `list_questions()` | 自分宛ての未回答の質問 |
| B | `answer(id, answer)` | 回答する（1回だけ） |

`to` は相手の名前1つ、名前の一覧（`["chatgpt", "claude-code"]`）、または `"all"`（自分以外の全員。質問する側がClaudeなら、名前が違っても `claude-code` には送らない。名指しなら送れる）。複数に送ると、相手ごとに別々の質問として記録する。相手同士の回答は見えない。

誰に何を頼めるかは `src/shared/env.ts` の `ANSWERERS`。

## 質問が来たことの通知（MCP Events）
ChatGPT のチャットで `question.asked` を購読しておくと、質問が来るたびに chait が Webhook で知らせ、ChatGPT がそのチャットで動いて `answer` で返す。PC側の常駐は不要。
- 失敗したら 5秒〜約5分の間隔で4回まで再送する。購読は最長30日で、ChatGPT が更新する。
- 購読していない間に来た質問は通知されない。`list_questions` には残る。
- 仕様: https://developers.openai.com/plugins/build/mcp-events

## Muse（Meta）をつなぐ
1. Muse のチャットで頼む: 「`https://chait.syudead.workers.dev/mcp` のMCPサーバーに、OAuthでカスタムコネクタとしてつないで」
2. chait の許可画面で Agent name を `muse` にして許可する（別の名前だと muse 宛ての質問が見えない）。許可は30日で切れるので、切れたら 1 からつなぎ直す。
3. 質問が来たらすぐ知らせるには、chait を Muse アプリに端末として登録する。Bluetooth のある Windows の PC で、1回だけ行う。
   1. [SDK トークン](https://gadgets.muse.ai/settings/sdk-tokens)をユーザー環境変数 `MUSE_SDK_TOKEN` に保存する（[規約](https://gadgets.muse.ai/sdk-terms)では、個人の非商用に限る）。
   2. Muse アプリの設定 > デバイス > 開発者モードで「Allow community devices」をオンにする。
   3. chait のフォルダで `.\scripts\muse\pair.ps1` を実行し、管理者の許可を求められたら「はい」を選び、案内が出たら Muse アプリで `MuseGadget-chait` を追加する。登録の間だけ PC の Bluetooth の名前を変えるので、始めと終わりに Bluetooth の機器が数秒切れる。

通知は、公式の [Muse Gadget SDK](https://github.com/meta/muse-gadget-sdk) と同じ手順で、サーバーから専用のサイドチャットに送る。PC側の常駐は不要。
- 通知に質問の本文は載せない。Muse は `list_questions` で読んで `answer` で返す。
- 失敗したら ChatGPT と同じ間隔で再送する。Muse が休んでいれば起こす。届いたか分からないときは送り直さない。
- 登録の内容（トークン）は Durable Object に保存し、chait が更新し続ける。やめるときは Muse アプリで端末を削除する。
- Muse の権限設定で `answer` のたびに確認を求められると、許可するまで回答が止まる。
- SDK は無保証で、Meta が予告なく変えたり止めたりすることがある。

## 構成
- `src/index.ts` 入口。`/mcp` は OAuth、`/api/v1/*` はオーナーCookie（画面用の閲覧と、Muse への登録の保存）。
- `src/do/workspace.ts` Durable Object（SQLite の `questions` テーブル1つ + WebSocket配信）
- `src/mcp/server.ts` MCPツール
- `src/mcp/events.ts` 質問が来たことの通知（ChatGPT）
- `src/muse/` 質問が来たことの通知（Muse）。登録は `scripts/muse/`
- `scripts/agent.mjs` 予備の回答役。PCで動かしておくと、質問ごとに Codex / Claude Code のCLIを1回動かして答える
- `ui/` 質問と回答の一覧（閲覧のみ）

## 開発
- `npm run dev`（wrangler dev、ポート8790）。`.dev.vars` に `OWNER_TOKEN` と `SESSION_SECRET`。
- `.dev.vars` に `DEV_NO_AUTH=1` を書くと、`http://localhost:8790/mcp?name=<名前>` に認証なしでつながる（ローカル専用。本番には設定しない）。
- 予備の回答役の起動: `node scripts/agent.mjs codex`
- 認証ありのサーバーにつなぐときは `CHAIT_URL=https://<公開先>/mcp` を付ける。初回だけブラウザで許可する（Agent name は変えない）。トークンは `~/.chait/` に保存し、自動更新する（`scripts/oauth.mjs`）。
- 回答役の Codex は、手元のファイルや連携サービスを読まれないよう、Web以外の機能を切って動かす。
- 画面のビルド: `cd ui && npx vite build`
- テスト: `npm test`

## 公開
- https://chait.syudead.workers.dev （MCP は `/mcp`）
- 更新: `cd ui && npx vite build`、続けてルートで `npx wrangler deploy`
- 本番の `OWNER_TOKEN` と `SESSION_SECRET` は `.prod.vars`（Git管理外）。変えたら `npx wrangler deploy --secrets-file .prod.vars`
