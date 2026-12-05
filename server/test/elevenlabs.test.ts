import { expect, test } from "bun:test";
import { createElevenLabs } from "../src/elevenlabs";

test("uploads audio with a target language and keeps credentials in the header", async () => {
  const adapter = createElevenLabs("server-key", (async (url, init) => {
    expect(url).toBe("https://api.elevenlabs.io/v1/dubbing/project");
    expect((init?.headers as Record<string, string>)["xi-api-key"]).toBe("server-key");
    const body = init?.body as FormData;
    expect(body.get("target_language")).toBe("da");
    expect(body.get("source_language")).toBeNull();
    expect(body.get("file")).toBeInstanceOf(Blob);
    return Response.json({ project_id: "project", language_ids: ["language"] });
  }) as typeof fetch);
  expect(await adapter.create(new Blob(["audio"]), "da")).toEqual({ projectId: "project", languageIds: ["language"] });
});

test("missing configuration never sends audio", async () => {
  const adapter = createElevenLabs("", (() => { throw new Error("must not call"); }) as unknown as typeof fetch);
  await expect(adapter.create(new Blob(["audio"]), "da")).rejects.toThrow("not configured");
});

test("provider errors do not expose response bodies", async () => {
  const adapter = createElevenLabs("key", (async () => new Response("private source details", { status: 429 })) as unknown as typeof fetch);
  await expect(adapter.create(new Blob(["audio"]), "da")).rejects.toThrow("ElevenLabs request failed (429)");
});
