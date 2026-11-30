import { expect, test } from "bun:test";
import { connectEvents } from "./events";

class FakeWS {
  static all: FakeWS[] = [];
  onopen: any; onmessage: any; onclose: any; onerror: any;
  constructor(public url: string) { FakeWS.all.push(this); }
  close() {}
}

function setup() {
  FakeWS.all = [];
  const timers: number[] = [];
  const realSet = globalThis.setTimeout;
  (globalThis as any).setTimeout = (() => { timers.push(1); return 0; }) as any;
  return { timers, restore: () => { globalThis.setTimeout = realSet; } };
}

test("close 4401 → onAuthFail, no reconnect", () => {
  const t = setup();
  try {
    let fails = 0;
    connectEvents({ url: "wss://x", secret: "s", token: "t", onEvent() {}, onAuthFail: () => fails++, WebSocketImpl: FakeWS as any });
    FakeWS.all[0].onclose({ code: 4401 });
    expect(fails).toBe(1);
    expect(t.timers.length).toBe(0);
  } finally { t.restore(); }
});

test("close 1006 → reconnect scheduled", () => {
  const t = setup();
  try {
    let fails = 0;
    connectEvents({ url: "wss://x", secret: "s", token: "t", onEvent() {}, onAuthFail: () => fails++, WebSocketImpl: FakeWS as any });
    FakeWS.all[0].onclose({ code: 1006 });
    expect(fails).toBe(0);
    expect(t.timers.length).toBe(1);
  } finally { t.restore(); }
});
