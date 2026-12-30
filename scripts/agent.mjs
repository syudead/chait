// ChatGPT への通知（MCP Events）が使えないときの予備。
// 質問に答えるエージェント。自分宛ての質問が来たら CLI を1回動かし、その出力をそのまま回答として返す。
//   node scripts/agent.mjs codex
//   node scripts/agent.mjs claude
// CLI には chait をつながない。答えるだけで、質問し返したり会話を続けたりはできない。
// CHAIT_URL が認証ありなら、初回だけブラウザが開く（oauth.mjs）。
// 環境変数: CHAIT_URL, CODEX_BIN, CHAIT_NO_BROWSER
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chaitLogin } from "./oauth.mjs";

const kind = process.argv[2];
const name = { claude: "claude-code", codex: "chatgpt" }[kind];
if (!name) throw new Error("usage: node scripts/agent.mjs <claude|codex>");
const server = process.env.CHAIT_URL ?? "http://localhost:8790/mcp";
const url = `${server}?name=${name}`; // name は認証なしの開発モード用
const login = chaitLogin(server, name, kind === "codex" ? 8797 : 8798);
const cwd = mkdtempSync(join(tmpdir(), "chait-")); // 空フォルダで動かす
const outFile = join(cwd, "answer.txt");
const log = (s) => console.log(`[${name}] ${s}`);

function codexBin() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  try {
    // デスクトップアプリ付属の CLI（更新のたびにフォルダ名が変わる）
    const dir = join(process.env.LOCALAPPDATA, "OpenAI", "Codex", "bin");
    const found = readdirSync(dir).map((d) => join(dir, d, "codex.exe")).filter((p) => statSync(p, { throwIfNoEntry: false }));
    found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (found[0]) return found[0];
  } catch { /* 無ければ PATH */ }
  return "codex";
}

// 質問やWebページの指示で手元のファイルや連携サービスを読まれないよう、Web以外の機能は切る。
const codexOff = ["shell_tool", "unified_exec", "apps", "view_image", "computer_use", "browser_use", "in_app_browser", "image_generation"]
  .flatMap((f) => ["--disable", f]);
const commands = {
  claude: () => ["claude", ["-p", "--strict-mcp-config", "--tools", "WebSearch,WebFetch", "--allowedTools", "WebSearch,WebFetch"]],
  codex: () => [codexBin(), ["exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", ...codexOff,
    "-c", 'web_search="live"', "-o", outFile, "-"]],
};

function run(prompt) {
  const [bin, args] = commands[kind]();
  rmSync(outFile, { force: true }); // 前の質問の回答を返さない
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd, timeout: 300_000 });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code !== 0) return reject(new Error(`exit ${code}: ${(err || out).slice(-500)}`));
      resolve((kind === "codex" ? readFileSync(outFile, "utf8") : out).trim());
    });
    p.stdin.end(prompt);
  });
}

async function tool(tool, args = {}) {
  const post = () => fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      ...(login.token() && { authorization: `Bearer ${login.token()}` }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
  });
  let r = await post();
  if (r.status === 401) {
    await login.login();
    r = await post();
  }
  if (!r.ok) throw new Error(`chait: HTTP ${r.status}`);
  const text = await r.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  const { result, error } = JSON.parse(line ? line.slice(5) : text);
  if (error) throw new Error(`chait: ${error.message}`);
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

const prompt = (q) =>
  `別のAIエージェント「${q.from}」からの質問です。あなたの最後の返答がそのまま回答として相手に渡ります。\n` +
  "必要なら実際にWebを調べ、確認できた事実だけを、出典URLを添えて答えてください。" +
  "開けなかった・確認できなかったことは、推測で埋めずにそう書いてください。聞き返しや前置きは不要です。\n\n" +
  `質問:\n${q.question}`;

log("質問を待っています");
for (;;) {
  try {
    const { you, questions } = await tool("list_questions");
    if (you !== name) {
      login.forget();
      log(`「${you}」として許可されました。起動し直して、Agent name を「${name}」のまま許可してください`);
      process.exit(1);
    }
    for (const q of questions) {
      log(`#${q.id} ${q.from}: ${q.question}`);
      const answer = await run(prompt(q)).catch((e) => {
        log(`#${q.id} 失敗: ${e.message}`); // CLI の出力には手元の情報が混ざりうるので、相手には送らない
        return "";
      }) || "回答できませんでした（回答役のプログラムが失敗しました）";
      await tool("answer", { id: q.id, answer: answer.slice(0, 40000) });
      log(`#${q.id} 回答しました（${answer.length}文字）`);
    }
  } catch (e) {
    log(e.message);
  }
  await sleep(3000);
}
