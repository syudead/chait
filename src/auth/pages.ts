// サインインと許可のページ（HTML）。スクリプトは使わない。見た目は ui/public/theme.css。
import { AGENTS, AGENT_IDS, isAgentId } from "../shared/agents";

export const MAX_NAME = 40;

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Cache-Control": "no-store",
};

const esc = (v: string) => v.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

const page = (title: string, body: string, status = 200) =>
  new Response(
    `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} - chait</title><link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/theme.css">
<main class="sheet"><a class="brand" href="/">chait</a><h1>${esc(title)}</h1>${body}</main></html>`,
    { status, headers: HEADERS },
  );

export const messagePage = (title: string, detail: string, status: number) =>
  page(title, `<p class="sub">${esc(detail)}</p>`, status);

export const loginPage = (next: string, error?: string, status = 200) =>
  page(
    "サインイン",
    `<form method="post" action="/login">
<input type="hidden" name="next" value="${esc(next)}">
<label class="field">OWNER_TOKEN<input type="password" name="token" autocomplete="current-password" required autofocus></label>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ""}
<button class="button primary">サインイン</button></form>`,
    status,
  );

export interface Consent {
  handle: string;
  clientName: string;
  clientDomain?: string | null;
  redirectHost: string;
  redirectIsLoopback: boolean;
}

/** アプリの名前から、どのエージェントかを推し量る。 */
function guess(clientName: string): string {
  const name = clientName.trim().toLowerCase();
  return AGENT_IDS.find((id) => id === name || AGENTS[id].label.toLowerCase() === name) ?? name.slice(0, MAX_NAME);
}

export function consentPage(c: Consent) {
  const guessed = guess(c.clientName);
  const known = isAgentId(guessed);
  const choice = (value: string, label: string, note: string, checked: boolean) =>
    `<label><input type="radio" name="agent" value="${value}"${checked ? " checked" : ""}>${label}<small>${note}</small></label>`;
  return page(
    `${c.clientName}の接続を許可しますか？`,
    `<div class="stack">
<dl class="facts"><dt>アプリの提供元</dt><dd>${c.clientDomain ? esc(c.clientDomain) : "未確認（アプリが自分で名乗った名前です）"}</dd>
<dt>許可の送り先</dt><dd>${esc(c.redirectHost)}</dd></dl>
${c.redirectIsLoopback ? `<p class="warn">このパソコンのアプリに許可を渡します。いま自分でそのアプリからサインインを始めた場合だけ、許可してください。</p>` : ""}
</div>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${esc(c.handle)}">
<fieldset class="choices"><legend>どのエージェントとしてつなぎますか</legend>
${AGENT_IDS.map((id) => choice(id, AGENTS[id].label, "質問と回答", id === guessed)).join("\n")}
${choice("other", "ほかの名前", "質問だけ", !known)}
<input class="input" name="other" maxlength="${MAX_NAME}" aria-label="ほかの名前" value="${known ? "" : esc(guessed)}">
</fieldset>
<div class="actions"><button class="button primary" name="decision" value="approve">許可する</button>
<button class="button" name="decision" value="deny">許可しない</button></div></form>`,
  );
}

/** 許可のフォームで選ばれた名前。選ばれていなければ空文字。 */
export function chosenName(form: FormData): string {
  const agent = String(form.get("agent") ?? "");
  const name = agent === "other" ? String(form.get("other") ?? "") : isAgentId(agent) ? agent : "";
  return name.trim().slice(0, MAX_NAME).toLowerCase();
}
