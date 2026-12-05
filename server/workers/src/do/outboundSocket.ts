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

const isThenable = (v: unknown): v is Promise<unknown> =>
  typeof (v as { then?: unknown } | null)?.then === "function";

/**
 * The fetch has to be the promise passed to waitUntil. A separate sentinel keeps the invocation
 * alive, and workerd still cancels the upgrade when the handler returns — live text never starts.
 * Message handlers run inside this same task, so a partial emit returned from onmessage stays alive
 * too. A fresh waitUntil from that callback is after the RPC has finished, and workerd drops it.
 */
export function connectOutbound(url: string, headers: Record<string, string>, waitUntil?: WaitUntil): SocketLike {
  let ws: WebSocket | null = null;
  let closed = false;
  const queued: string[] = [];
  const on = {
    message: null as ((ev: { data: unknown }) => void | Promise<void>) | null,
    close: null as ((ev: { code?: number; reason?: string }) => void) | null,
    error: null as ((ev: unknown) => void) | null,
  };
  const ac = new AbortController();
  let wakeClose: () => void = () => {};
  const untilClose = new Promise<void>((resolve) => {
    wakeClose = () => resolve();
  });

  const lifetime = (async () => {
    const pending = fetch(asHttp(url), {
      headers: { ...headers, Upgrade: "websocket" },
      signal: ac.signal,
    });
    // A close before the upgrade must not leave the fetch rejection unhandled.
    const guarded = pending.then(
      (res) => ({ ok: true as const, res }),
      (e: unknown) => ({ ok: false as const, e }),
    );
    const winner = await Promise.race([guarded, untilClose.then(() => ({ ok: "aborted" as const }))]);
    if (winner.ok === "aborted") return;
    if (!winner.ok) {
      if (!closed) {
        console.log(`[stream] outbound connect failed: ${winner.e}`);
        on.error?.(winner.e);
        on.close?.({});
      }
      return;
    }
    const w = winner.res.webSocket;
    if (!w) {
      await winner.res.body?.cancel().catch(() => {});
      if (!closed) {
        const err = new Error(`outbound connect failed: HTTP ${winner.res.status}`);
        console.log(`[stream] ${err.message}`);
        on.error?.(err);
        on.close?.({});
      }
      return;
    }
    w.accept();
    w.binaryType = "arraybuffer";
    ws = w;

    const inbox: unknown[] = [];
    let wake: () => void = () => {};
    const ping = () => {
      const fn = wake;
      wake = () => {};
      fn();
    };
    const park = () =>
      new Promise<void>((resolve) => {
        wake = resolve;
      });
    let closeEv: { code?: number; reason?: string } | null = null;
    w.addEventListener("message", (ev) => {
      inbox.push((ev as { data: unknown }).data);
      ping();
    });
    w.addEventListener("close", (ev) => {
      closeEv = ev as { code?: number; reason?: string };
      ping();
    });
    w.addEventListener("error", (ev) => on.error?.(ev));
    for (const m of queued.splice(0)) w.send(m);
    if (closed) {
      try {
        w.close();
      } catch {
        closeEv = {};
      }
    }
    while (closeEv === null) {
      while (inbox.length) {
        const data = inbox.shift();
        try {
          const ret = on.message?.({ data });
          if (isThenable(ret)) await ret;
        } catch (e) {
          console.log(`[stream] outbound message FAILED ${e}`);
        }
      }
      if (closeEv !== null) break;
      if (inbox.length === 0) await park();
    }
    try {
      on.close?.(closeEv ?? {});
    } catch (e) {
      console.log(`[stream] outbound close FAILED ${e}`);
    }
  })();

  waitUntil?.(lifetime);
  return {
    send(data: string) {
      if (ws) ws.send(data);
      else queued.push(data);
    },
    close() {
      closed = true;
      ac.abort();
      try {
        ws?.close();
      } catch {}
      // No socket yet: release the request. Abort cancels the upgrade.
      if (!ws) wakeClose();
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
