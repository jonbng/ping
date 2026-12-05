// Outbound WebSocket for the Durable Objects (workerd has no new WebSocket(url, {headers}); the
// documented way is fetch with an Upgrade header). Returns the shared SocketLike the
// ElevenLabsRealtimeTranscriber expects — synchronously, even though the connection is async:
// sends queue until the socket arrives, and the session's handlers see one socket either way.
import type { SocketLike } from "../../../src/realtime";

/** Keeps the calling Durable Object request alive until the promise settles. */
export type WaitUntil = (p: Promise<unknown>) => void;

/** workerd rejects `fetch("wss://…")` ("Fetch API cannot load"). Upgrade http(s) instead. */
export function asHttp(url: string): string {
  if (url.startsWith("wss://")) return `https://${url.slice("wss://".length)}`;
  if (url.startsWith("ws://")) return `http://${url.slice("ws://".length)}`;
  return url;
}

export function connectOutbound(url: string, headers: Record<string, string>, waitUntil?: WaitUntil): SocketLike {
  let ws: WebSocket | null = null;
  let closed = false;
  let settled = false;
  const queued: string[] = [];
  const on = {
    message: null as ((ev: { data: unknown }) => void) | null,
    close: null as ((ev: { code?: number; reason?: string }) => void) | null,
    error: null as ((ev: unknown) => void) | null,
  };
  // The fetch is still in flight when PairDO.start returns. Without this, workerd cancels it
  // and live transcription never starts. The promise resolves when the socket closes.
  let finish = () => {};
  const lifetime = new Promise<void>((resolve) => {
    finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
  });
  waitUntil?.(lifetime);
  void fetch(asHttp(url), { headers: { ...headers, Upgrade: "websocket" } })
    .then((res) => {
      const w = res.webSocket;
      if (!w) throw new Error(`outbound connect failed: HTTP ${res.status}`);
      w.accept();
      ws = w;
      w.addEventListener("message", (ev) => on.message?.(ev as { data: unknown }));
      w.addEventListener("close", (ev) => {
        on.close?.(ev as { code?: number; reason?: string });
        finish();
      });
      w.addEventListener("error", (ev) => on.error?.(ev));
      for (const m of queued.splice(0)) w.send(m);
      if (closed) {
        try {
          w.close();
        } catch {
          finish();
        }
      }
    })
    .catch((e) => {
      // A failed connect surfaces as the socket error the session's fail() path handles.
      on.error?.(e);
      on.close?.({});
      finish();
    });
  return {
    send(data: string) {
      if (ws) ws.send(data);
      else queued.push(data);
    },
    close() {
      closed = true;
      try {
        ws?.close();
      } catch {}
      // No socket yet: release the request. The in-flight fetch is cancelled with it.
      if (!ws) finish();
    },
    get onmessage() {
      return on.message;
    },
    set onmessage(f) {
      on.message = f;
    },
    get onclose() {
      return on.close;
    },
    set onclose(f) {
      on.close = f;
    },
    get onerror() {
      return on.error;
    },
    set onerror(f) {
      on.error = f;
    },
  };
}
