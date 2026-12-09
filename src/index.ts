// 担当: api。Worker の入口（OAuthプロバイダ、/mcp、/api/v1、/login、静的アセット）。
import { Hono } from "hono";
import type { Env } from "./shared/env";

export { WorkspaceDO } from "./do/workspace";

const app = new Hono<{ Bindings: Env }>();
app.get("/api/v1/health", (c) => c.json({ ok: true }));

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
