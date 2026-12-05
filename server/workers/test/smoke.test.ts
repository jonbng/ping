// The Workers shell boots in real workerd (plan Task 3 gate): health is open, everything else needs
// the shared secret, and errors are JSON — the exact shapes the VPS relay returns, so the phone
// can't tell the shells apart.
import { SELF } from "cloudflare:test";
import { expect, test } from "vitest";

test("/health is open and says ok", async () => {
  const r = await SELF.fetch("https://relay.test/health");
  expect(r.status).toBe(200);
  expect(await r.text()).toBe("ok");
});

test("without the secret every route is 401 JSON", async () => {
  const r = await SELF.fetch("https://relay.test/me");
  expect(r.status).toBe(401);
  expect(await r.json()).toEqual({ error: "unauthorized" });
});

test("a wrong secret is still 401; a right one passes the gate (404 until routing lands)", async () => {
  const bad = await SELF.fetch("https://relay.test/register", {
    method: "POST",
    headers: { "x-ping-secret": "nope" },
    body: "{}",
  });
  expect(bad.status).toBe(401);
  expect(await bad.json()).toEqual({ error: "unauthorized" });
  const ok = await SELF.fetch("https://relay.test/register", {
    method: "POST",
    headers: { "x-ping-secret": "test-secret" },
    body: "{}",
  });
  expect(ok.status).toBe(404);
  expect(await ok.json()).toEqual({ error: "not_found" });
});
