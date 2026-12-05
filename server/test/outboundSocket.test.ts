import { expect, test } from "bun:test";
import { asHttp, connectOutbound } from "../workers/src/do/outboundSocket";

test("outbound websocket fetch uses http(s), which workerd can upgrade", () => {
  expect(asHttp("wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v3_live&audio_format=pcm_16000")).toBe(
    "https://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v3_live&audio_format=pcm_16000",
  );
  expect(asHttp("ws://127.0.0.1:9/realtime")).toBe("http://127.0.0.1:9/realtime");
  expect(asHttp("https://api.elevenlabs.io/v1/speech-to-text/realtime")).toBe("https://api.elevenlabs.io/v1/speech-to-text/realtime");
});

test("connectOutbound holds the caller until the upgrade fails", async () => {
  const original = globalThis.fetch;
  let seen = "";
  let rejectFetch: (e: unknown) => void = () => {};
  globalThis.fetch = ((input: string | URL | Request) => {
    seen = String(input);
    return new Promise<Response>((_resolve, reject) => {
      rejectFetch = reject;
    });
  }) as typeof fetch;
  try {
    const held: Promise<unknown>[] = [];
    const sock = connectOutbound("wss://api.elevenlabs.io/v1/speech-to-text/realtime?x=1", { "xi-api-key": "k" }, (p) => held.push(p));
    expect(seen).toBe("https://api.elevenlabs.io/v1/speech-to-text/realtime?x=1");
    expect(held).toHaveLength(1);
    let settled = false;
    void Promise.resolve(held[0]).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    sock.close(); // the socket never arrived: the hold releases and the fetch is dropped
    await held[0];
    expect(settled).toBe(true);
    rejectFetch(new Error("cancelled"));
  } finally {
    globalThis.fetch = original;
  }
});

/** A socket the upgrade can resolve with. close() fires the close listener, like workerd. */
class FakeUpgrade {
  accepted = false;
  binaryType = "blob";
  sent: string[] = [];
  private listeners: Record<string, ((ev: unknown) => void)[]> = {};
  accept() {
    this.accepted = true;
  }
  send(data: string) {
    this.sent.push(data);
  }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  close() {
    for (const fn of this.listeners.close ?? []) fn({ code: 1000, reason: "" });
  }
  emit(data: unknown) {
    for (const fn of this.listeners.message ?? []) fn({ data });
  }
}

test("the held promise is the upgrade, and it stays open until the socket closes", async () => {
  const original = globalThis.fetch;
  const ws = new FakeUpgrade();
  let resolveFetch: (res: Response) => void = () => {};
  let headers: Record<string, string> = {};
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toBe("https://example.test/realtime");
    headers = { ...(init?.headers as Record<string, string>) };
    return new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
  }) as typeof fetch;
  try {
    const held: Promise<unknown>[] = [];
    const sock = connectOutbound("wss://example.test/realtime", { "xi-api-key": "k" }, (p) => held.push(p));
    sock.send('{"message_type":"input_audio_chunk"}');
    let settled = false;
    void held[0].then(() => {
      settled = true;
    });
    resolveFetch({ status: 101, webSocket: ws } as unknown as Response);
    await new Promise((r) => setTimeout(r, 0));
    expect(ws.accepted).toBe(true);
    expect(ws.binaryType).toBe("arraybuffer");
    expect(ws.sent).toEqual(['{"message_type":"input_audio_chunk"}']);
    expect(headers.Upgrade).toBe("websocket");
    expect(headers["xi-api-key"]).toBe("k");
    expect(settled).toBe(false); // the upgrade completing is not the end of the hold

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const got: unknown[] = [];
    sock.onmessage = (ev) => {
      got.push(ev.data);
      return gate;
    };
    ws.emit("partial");
    await new Promise((r) => setTimeout(r, 0));
    expect(got).toEqual(["partial"]);
    ws.close();
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false); // the in-flight handler is part of the hold
    release();
    await held[0];
    expect(settled).toBe(true);
  } finally {
    globalThis.fetch = original;
  }
});

test("a refused upgrade fails the socket and releases the hold", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new Error("Fetch API cannot load"))) as typeof fetch;
  try {
    const held: Promise<unknown>[] = [];
    const sock = connectOutbound("wss://api.elevenlabs.io/v1/speech-to-text/realtime", { "xi-api-key": "k" }, (p) => held.push(p));
    const errors: unknown[] = [];
    let closed = false;
    sock.onerror = (e) => errors.push(e);
    sock.onclose = () => {
      closed = true;
    };
    await held[0];
    expect(closed).toBe(true);
    expect(String((errors[0] as Error).message ?? errors[0])).toContain("Fetch API cannot load");
  } finally {
    globalThis.fetch = original;
  }
});
