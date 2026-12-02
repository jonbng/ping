import { expect, test } from "bun:test";
import { createSoundSync, friendSoundMap } from "./syncCore";

const bell = { v: 1 as const, voice: "bell" as const, motif: "up" as const, pitch: "low" as const };
const hum = { v: 1 as const, voice: "hum" as const, motif: "fall" as const, pitch: "mid" as const };

test("friendSoundMap keeps only sounds this build knows, as canonical JSON", () => {
  expect(
    friendSoundMap([
      { id: "a", sound: bell },
      { id: "b", sound: { v: 2, voice: "bell", motif: "up", pitch: "low" } as never },
      { id: "c" },
    ]),
  ).toEqual({ a: '{"v":1,"voice":"bell","motif":"up","pitch":"low"}' });
});

function manual() {
  const queue: (() => void)[] = [];
  return {
    schedule: (fn: () => void) => {
      queue.push(fn);
      return () => queue.splice(queue.indexOf(fn), 1);
    },
    flush: () => queue.splice(0).forEach((f) => f()),
  };
}

test("a burst of changes sends once, and an unchanged map isn't resent", async () => {
  const sent: Record<string, string>[] = [];
  const clock = manual();
  const sync = createSoundSync(async (m) => void sent.push(m), clock.schedule);
  sync(friendSoundMap([{ id: "a", sound: bell }]));
  sync(friendSoundMap([{ id: "a", sound: hum }]));
  sync(friendSoundMap([{ id: "a", sound: bell }, { id: "b", sound: hum }]));
  clock.flush();
  expect(sent.length).toBe(1);
  expect(Object.keys(sent[0])).toEqual(["a", "b"]);
  sync(friendSoundMap([{ id: "b", sound: hum }, { id: "a", sound: bell }]));
  clock.flush();
  expect(sent.length).toBe(1);
  sync(friendSoundMap([{ id: "a", sound: hum }]));
  clock.flush();
  expect(sent.length).toBe(2);
});

test("a failed send is retried on the next change even if the map is the same", async () => {
  let fail = true;
  let calls = 0;
  const clock = manual();
  const sync = createSoundSync(async () => {
    calls++;
    if (fail) throw new Error("no native module");
  }, clock.schedule);
  sync({ a: "x" });
  clock.flush();
  await Promise.resolve();
  fail = false;
  sync({ a: "x" });
  clock.flush();
  expect(calls).toBe(2);
});
