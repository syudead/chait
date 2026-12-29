// chait への OAuth ログイン。初回だけブラウザで許可し、以後は保存したトークンを自動更新する。
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { auth } from "@modelcontextprotocol/client";

function openBrowser(url) {
  console.log(`ブラウザで許可してください:\n${url}`);
  if (process.env.CHAIT_NO_BROWSER) return;
  const [bin, args] = { win32: ["rundll32", ["url.dll,FileProtocolHandler"]], darwin: ["open", []] }[process.platform] ?? ["xdg-open", []];
  spawn(bin, [...args, url], { stdio: "ignore" }).on("error", () => {});
}

/** @returns {{ token(): string | undefined, login(): Promise<void>, forget(): void }} */
export function chaitLogin(serverUrl, name, port) {
  const dir = join(homedir(), ".chait");
  const file = join(dir, `${new URL(serverUrl).host.replace(/[^\w.-]/g, "_")}-${name}.json`);
  const redirectUrl = `http://127.0.0.1:${port}/callback`;
  let saved = {};
  try { saved = JSON.parse(readFileSync(file, "utf8")); } catch { /* 未ログイン */ }
  const save = (patch) => {
    saved = { ...saved, ...patch };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
  };
  const forget = () => { saved = {}; rmSync(file, { force: true }); };

  let verifier, discovery, state;
  const provider = {
    redirectUrl,
    clientMetadata: {
      client_name: name, redirect_uris: [redirectUrl], response_types: ["code"],
      grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "none",
    },
    state: () => (state = randomBytes(16).toString("hex")),
    clientInformation: () => saved.client,
    saveClientInformation: (client) => save({ client }),
    tokens: () => saved.tokens,
    saveTokens: (tokens) => save({ tokens }),
    codeVerifier: () => verifier,
    saveCodeVerifier: (v) => { verifier = v; },
    discoveryState: () => discovery,
    saveDiscoveryState: (d) => { discovery = d; },
    invalidateCredentials: (scope) => {
      if (scope === "all") forget();
      if (scope === "client") save({ client: undefined });
      if (scope === "tokens") save({ tokens: undefined });
      if (scope === "all" || scope === "discovery") discovery = undefined;
    },
    redirectToAuthorization: (url) => openBrowser(url.href),
  };

  /** ブラウザから戻ってくる認可コードを待つ。 */
  function listen() {
    let done;
    const params = new Promise((resolve) => (done = resolve));
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, redirectUrl);
      if (u.pathname !== "/callback" || !state || u.searchParams.get("state") !== state) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end("完了しました。このタブは閉じてください。");
      done(u.searchParams);
    });
    return new Promise((resolve, reject) => {
      srv.on("error", reject);
      srv.listen(port, "127.0.0.1", () => resolve({ params, close: () => srv.close() }));
    });
  }

  /** 401 のときに呼ぶ。更新できれば更新し、できなければブラウザで許可を求める。 */
  async function login() {
    const callback = await listen();
    try {
      if ((await auth(provider, { serverUrl })) === "AUTHORIZED") return;
      const p = await callback.params;
      if (!p.get("code")) throw new Error(`許可されませんでした（${p.get("error") ?? "no code"}）`);
      await auth(provider, { serverUrl, authorizationCode: p.get("code"), iss: p.get("iss") ?? undefined });
    } finally {
      callback.close();
    }
  }

  return { token: () => saved.tokens?.access_token, login, forget };
}
