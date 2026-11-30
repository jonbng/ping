import type { ServerEvent } from "./client";

export function connectEvents(opts: {
  url: string; // ws(s) base, e.g. wss://host
  secret: string;
  token: string;
  onEvent: (e: ServerEvent) => void;
  onOpen?: () => void;
  onAuthFail?: () => void;
  WebSocketImpl?: typeof WebSocket;
}): () => void {
  let ws: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delay = 1000;
  let closed = false;

  const open = () => {
    if (closed) return;
    const q = `secret=${encodeURIComponent(opts.secret)}&token=${encodeURIComponent(opts.token)}`;
    const WS = opts.WebSocketImpl ?? WebSocket;
    const sock = new WS(`${opts.url}/events?${q}`);
    ws = sock;
    sock.onopen = () => {
      delay = 1000;
      opts.onOpen?.();
    };
    sock.onmessage = (m) => {
      try {
        opts.onEvent(JSON.parse(String(m.data)) as ServerEvent);
      } catch {}
    };
    sock.onclose = (ev?: { code?: number }) => {
      if (ws === sock) ws = null;
      if (closed) return;
      if (ev?.code === 4401) {
        closed = true;
        opts.onAuthFail?.();
        return;
      }
      timer = setTimeout(open, delay);
      delay = Math.min(delay * 2, 30000);
    };
    sock.onerror = () => {
      try {
        sock.close();
      } catch {}
    };
  };
  open();

  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    const s = ws;
    ws = null;
    if (s) {
      s.onclose = null;
      try {
        s.close();
      } catch {}
    }
  };
}
