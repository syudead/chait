import { it, expect } from "vitest"; import { SELF } from "cloudflare:test"; it("health", async () => { const r = await SELF.fetch("http://x/api/v1/health"); expect(r.status).toBe(200); });
