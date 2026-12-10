// 公式MCPクライアントSDKで、OAuth（DCR + PKCE）経由で chait に接続して数ツールを呼ぶ手動テスト。
// 使い方: node scripts/mcp-oauth-test.mjs [http://localhost:8790/mcp]
// 表示された認可URLをブラウザで開き、オーナーとして同意すると続きが走る。
import http from "node:http";
import { Client, StreamableHTTPClientTransport, UnauthorizedError, LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/client";

const serverUrl = new URL(process.argv[2] ?? "http://localhost:8790/mcp");
const CALLBACK_PORT = 8799;
const redirectUrl = `http://127.0.0.1:${CALLBACK_PORT}/callback`;

const store = { client: undefined, tokens: undefined, verifier: undefined };
const authProvider = {
  get redirectUrl() { return redirectUrl; },
  get clientMetadata() {
    return { client_name: "chait-oauth-test", redirect_uris: [redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  },
  clientInformation: () => store.client,
  saveClientInformation: (c) => { store.client = c; },
  tokens: () => store.tokens,
  saveTokens: (t) => { store.tokens = t; },
  saveCodeVerifier: (v) => { store.verifier = v; },
  codeVerifier: () => store.verifier,
  redirectToAuthorization: (url) => { console.log(`AUTHORIZE_URL ${url.href}`); },
};

const codePromise = new Promise((resolve, reject) => {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, redirectUrl);
    if (u.pathname !== "/callback") { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("認可完了。このタブは閉じてよい。");
    srv.close();
    u.searchParams.get("code") ? resolve(u.searchParams) : reject(new Error(`no code: ${u.search}`));
  });
  srv.listen(CALLBACK_PORT, "127.0.0.1");
  setTimeout(() => { srv.close(); reject(new Error("timeout waiting for consent")); }, 5 * 60_000).unref();
});

const makeTransport = () => new StreamableHTTPClientTransport(serverUrl, { authProvider });
const client = new Client({ name: "chait-oauth-test", version: "0.0.1" });
console.log(`client LATEST_PROTOCOL_VERSION=${LATEST_PROTOCOL_VERSION}`);

let transport = makeTransport();
try {
  await client.connect(transport);
} catch (e) {
  if (!(e instanceof UnauthorizedError)) throw e;
  const params = await codePromise;
  await transport.finishAuth(params);
  console.log("token obtained:", Object.keys(store.tokens ?? {}).join(","));
  transport = makeTransport();
  await client.connect(transport);
}

console.log("negotiated protocol:", client.getNegotiatedProtocolVersion?.() ?? "(n/a)");
const tools = await client.listTools();
console.log("tools:", tools.tools.map((t) => t.name).join(" "));
for (const [name, args] of [["whoami", {}], ["list_open_tasks", {}], ["check_inbox", { ack: false }]]) {
  const r = await client.callTool({ name, arguments: args });
  console.log(`--- ${name}${r.isError ? " (error)" : ""}\n${r.content.map((c) => c.text ?? "").join("\n").slice(0, 600)}`);
}

// リフレッシュトークンでの更新も確かめる
if (store.tokens?.refresh_token) {
  const { refreshAuthorization, discoverAuthorizationServerMetadata } = await import("@modelcontextprotocol/client");
  const meta = await discoverAuthorizationServerMetadata(new URL(serverUrl.origin));
  const t = await refreshAuthorization(new URL(serverUrl.origin), { metadata: meta, clientInformation: store.client, refreshToken: store.tokens.refresh_token, resource: serverUrl });
  console.log("refresh ok:", Boolean(t.access_token), "new refresh token:", t.refresh_token !== store.tokens.refresh_token);
}
await client.close();
process.exit(0);
