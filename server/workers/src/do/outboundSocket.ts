// Outbound WebSocket for the Durable Objects (workerd has no new WebSocket(url, {headers}); the
// documented way is fetch with an Upgrade header). Returns the shared SocketLike the
// ElevenLabsRealtimeTranscriber expects — synchronously, even though the connection is async:
// sends queue until the socket arrives, and the session's handlers see one socket either way.
import type { SocketLike } from "../../../src/realtime";

export function connectOutbound(url: string, headers: Record<string, string>): SocketLike {
  let ws: WebSocket | null = null;
  let closed = false;
  const queued: string[] = [];
  const on = {
    message: null as ((ev: { data: unknown }) => void) | null,
    close: null as ((ev: { code?: number; reason?: string }) => void) | null,
    error: null as ((ev: unknown) => void) | null,
  };
  void fetch(url, { headers: { ...headers, Upgrade: "websocket" } })
    .then((res) => {
      const w = res.webSocket;
      if (!w) throw new Error(`outbound connect failed: HTTP ${res.status}`);
      w.accept();
      ws = w;
      w.addEventListener("message", (ev) => on.message?.(ev as { data: unknown }));
      w.addEventListener("close", (ev) => on.close?.(ev as { code?: number; reason?: string }));
      w.addEventListener("error", (ev) => on.error?.(ev));
      for (const m of queued.splice(0)) w.send(m);
      if (closed) {
        try {
          w.close();
        } catch {}
      }
    })
    .catch((e) => {
      // A failed connect surfaces as the socket error the session's fail() path handles.
      on.error?.(e);
      on.close?.({});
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
