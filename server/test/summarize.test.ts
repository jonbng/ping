import { expect, test } from "bun:test";
import { DEFAULT_SUMMARY_MODEL, DeepInfraSummarizer } from "../src/summarize";

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit }[] = []) {
  return (async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

test("DeepInfraSummarizer sends model, system prompt and transcript, returns trimmed text", async () => {
  const seen: { url?: string; init?: RequestInit }[] = [];
  const s = new DeepInfraSummarizer("k", undefined, fakeFetch(200, { choices: [{ message: { content: "  Hi.  " } }] }, seen));
  expect(await s.summarize("Ana: hej")).toBe("Hi.");
  expect(seen[0].url).toBe("https://api.deepinfra.com/v1/openai/chat/completions");
  expect((seen[0].init!.headers as Record<string, string>).Authorization).toBe("Bearer k");
  const req = JSON.parse(seen[0].init!.body as string);
  expect(req.model).toBe(DEFAULT_SUMMARY_MODEL);
  expect(req.messages[0].role).toBe("system");
  expect(req.messages[1]).toEqual({ role: "user", content: "Ana: hej" });
});

test("DeepInfraSummarizer returns null for empty content", async () => {
  const s = new DeepInfraSummarizer("k", "m", fakeFetch(200, { choices: [{ message: { content: " " } }] }));
  expect(await s.summarize("x")).toBeNull();
});

test("DeepInfraSummarizer throws on a non-2xx response", async () => {
  const s = new DeepInfraSummarizer("k", "m", fakeFetch(401, "bad key"));
  await expect(s.summarize("x")).rejects.toThrow("HTTP 401");
});
