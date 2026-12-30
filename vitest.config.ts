import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: { bindings: { OWNER_TOKEN: "test-owner", SESSION_SECRET: "test-secret", DEV_NO_AUTH: "" } },
    }),
  ],
  test: { include: ["test/**/*.test.ts"] },
});
