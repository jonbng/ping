import { beforeEach, expect, test } from "bun:test";
import { ApiError, type Me, type FriendSummary } from "../api/client";
import { boot } from "./boot";
import { useStore } from "./store";

const me: Me = { id: "u1", code: "ABC", name: "Ann", color: "#ff6b4a", eyes: "dots", shape: "round" };
const friend: FriendSummary = {
  id: "u2", name: "Bo", color: "#4aa8ff", eyes: "happy", shape: "bean", lastMessageAt: 5, unheard: 1,
};

function fakes(opts: { identity: { id: string; token: string } | null; meFn?: () => Promise<Me> }) {
  const calls = { cleared: 0, configured: [] as any[] };
  return {
    calls,
    deps: {
      api: { me: opts.meFn ?? (async () => me), friends: async () => [friend] },
      identity: {
        load: async () => opts.identity,
        clear: async () => { calls.cleared++; },
      },
      walkie: { configure: async (c: any) => { calls.configured.push(c); } },
    },
  };
}

beforeEach(() => useStore.setState({ me: null, friends: [], order: [], threads: {} }));

test("no identity → onboarding", async () => {
  const f = fakes({ identity: null });
  expect(await boot(f.deps)).toBe("onboarding");
  expect(f.calls.configured.length).toBe(0);
});

test("stored token rejected (401) → identity cleared, onboarding", async () => {
  const f = fakes({
    identity: { id: "u1", token: "t" },
    meFn: async () => { throw new ApiError(401, "unauthorized"); },
  });
  expect(await boot(f.deps)).toBe("onboarding");
  expect(f.calls.cleared).toBe(1);
  expect(f.calls.configured.length).toBe(0);
});

test("non-401 failure rethrows and keeps identity", async () => {
  const f = fakes({ identity: { id: "u1", token: "t" }, meFn: async () => { throw new Error("net"); } });
  await expect(boot(f.deps)).rejects.toThrow("net");
  expect(f.calls.cleared).toBe(0);
});

test("valid identity → configure called with token, ready", async () => {
  const f = fakes({ identity: { id: "u1", token: "tok" } });
  expect(await boot(f.deps)).toBe("ready");
  expect(f.calls.configured[0]).toMatchObject({ deviceId: "u1", token: "tok", displayName: "Ann" });
  expect(useStore.getState().me?.id).toBe("u1");
  expect(useStore.getState().friends[0].id).toBe("u2");
});

const unheard = (id: string) => useStore.getState().friends.find((f) => f.id === id)!.unheard;
function seed() {
  const s = useStore.getState();
  s.setMe(me);
  s.setFriends([{ ...friend, unheard: 0 }, { ...friend, id: "u3", lastMessageAt: 9, unheard: 0 }]);
  return s;
}

test("ended to me increments unheard and bumps order with no thread loaded", () => {
  const s = seed();
  s.applyEvent({ type: "message", phase: "ended", msgId: "m2", from: "u2", to: "u1", at: 20, durationMs: 5 });
  expect(unheard("u2")).toBe(1);
  expect(useStore.getState().order[0]).toBe("u2");
});

test("ended from me does not change unheard", () => {
  const s = seed();
  s.applyEvent({ type: "message", phase: "ended", msgId: "m3", from: "u1", to: "u2", at: 20 });
  expect(unheard("u2")).toBe(0);
});

test("heard decrements with no thread loaded, floor 0", () => {
  const s = seed();
  s.applyEvent({ type: "message", phase: "ended", msgId: "m2", from: "u2", to: "u1", at: 20 });
  s.applyEvent({ type: "heard", msgId: "m2", from: "u2" });
  expect(unheard("u2")).toBe(0);
  s.applyEvent({ type: "heard", msgId: "m2", from: "u2" });
  expect(unheard("u2")).toBe(0);
});

test("heard marks loaded row heard", () => {
  const s = seed();
  s.setThread("u2", [
    { id: "m1", from: "u2", to: "u1", startedAt: 1, endedAt: 2, durationMs: 1, truncated: false,
      transcript: null, transcriptStatus: "none", heard: false, levels: "" },
  ]);
  s.applyEvent({ type: "heard", msgId: "m1", from: "u2" });
  expect(useStore.getState().threads["u2"][0].heard).toBe(true);
});

test("duplicate ended counts once", () => {
  const s = seed();
  const ev = { type: "message", phase: "ended", msgId: "m9", from: "u2", to: "u1", at: 20 } as const;
  s.applyEvent(ev);
  s.applyEvent(ev);
  expect(unheard("u2")).toBe(1);
});

test("duplicate heard decrements once", () => {
  const s = seed();
  for (const id of ["a", "b"]) s.applyEvent({ type: "message", phase: "ended", msgId: id, from: "u2", to: "u1", at: 20 });
  s.applyEvent({ type: "heard", msgId: "a", from: "u2" });
  s.applyEvent({ type: "heard", msgId: "a", from: "u2" });
  expect(unheard("u2")).toBe(1);
});

test("heard for already-heard loaded row does not decrement", () => {
  const s = seed();
  s.setFriends([{ ...friend, unheard: 2 }]);
  s.setThread("u2", [
    { id: "m1", from: "u2", to: "u1", startedAt: 1, endedAt: 2, durationMs: 1, truncated: false,
      transcript: null, transcriptStatus: "none", heard: true, levels: "" },
  ]);
  s.applyEvent({ type: "heard", msgId: "m1", from: "u2" });
  expect(unheard("u2")).toBe(2);
});

test("setFriends resets dedupe", () => {
  const s = seed();
  const ev = { type: "message", phase: "ended", msgId: "m9", from: "u2", to: "u1", at: 20 } as const;
  s.applyEvent(ev);
  s.setFriends([{ ...friend, unheard: 0 }]);
  s.applyEvent(ev);
  expect(unheard("u2")).toBe(1);
});
