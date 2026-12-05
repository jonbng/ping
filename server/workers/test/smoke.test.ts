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

test("a wrong secret is still 401; a right one passes the gate (route rules apply after)", async () => {
  const bad = await SELF.fetch("https://relay.test/register", {
    method: "POST",
    headers: { "x-ping-secret": "nope" },
    body: "{}",
  });
  expect(bad.status).toBe(401);
  expect(await bad.json()).toEqual({ error: "unauthorized" });
  // Past the gate: /metrics needs no bearer, and a valid report is accepted (TelemetryDO is Task 8).
  const ok = await SELF.fetch("https://relay.test/metrics", {
    method: "POST",
    headers: { "x-ping-secret": "test-secret", "content-type": "application/json" },
    body: JSON.stringify({ msgId: "m", role: "receiver", rttMs: 5, marks: { woken: 0 } }),
  });
  expect(ok.status).toBe(204);
  // Past the gate but no bearer: /register is a tokened route, so 401 comes from the route itself.
  const noBearer = await SELF.fetch("https://relay.test/register", {
    method: "POST",
    headers: { "x-ping-secret": "test-secret" },
    body: "{}",
  });
  expect(noBearer.status).toBe(401);
});
