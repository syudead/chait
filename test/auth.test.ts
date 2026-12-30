import { describe, it, expect } from "vitest";
import { createExecutionContext, env, SELF } from "cloudflare:test";
import worker from "../src/index";

const BASE = "http://localhost";
const login = (next: string, token = "test-owner", ip = "192.0.2.1") =>
  SELF.fetch(`${BASE}/login`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", "CF-Connecting-IP": ip },
    body: new URLSearchParams({ token, next }),
  });

describe("auth", () => {
  it.each([
    ["/authorize?a=1&b=%2F", "/authorize?a=1&b=%2F"],
    ["//evil.example", "/"], ["/\\evil.example", "/"], ["/\t/evil.example", "/"], ["/.//evil.example", "/"], ["https://evil.example/", "/"],
  ])("after sign-in, next=%j goes to %s", async (next, location) => {
    const res = await login(next);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(location);
  });

  it("limits sign-in attempts per address", async () => {
    const ip = "192.0.2.2";
    for (let i = 0; i < 10; i++) expect((await login("/", "wrong", ip)).status).toBe(401);
    expect((await login("/", "test-owner", ip)).status).toBe(429);
    expect((await login("/", "test-owner", "192.0.2.3")).status).toBe(303);
  });

  it("skips MCP sign-in only for local development", async () => {
    const fetch = (origin: string, dev: string) =>
      worker.fetch!(new Request(`${origin}/mcp`, { method: "POST" }) as any, { ...env, DEV_NO_AUTH: dev } as any, createExecutionContext());
    expect((await fetch("http://localhost:8790", "1")).status).toBe(400); // 名前を付けるよう求められるところまで進む
    expect((await fetch("http://localhost:8790", "")).status).toBe(401);
    expect((await fetch("https://chait.example.com", "1")).status).toBe(401);
  });
});
