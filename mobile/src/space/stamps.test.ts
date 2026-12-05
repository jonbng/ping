import { expect, test } from "bun:test";
import { SITTING_GAP_MS, stampLabel, stampsFor } from "./stamps";

const at = (m: number, d: number, h: number, min = 0, y = 2026) => new Date(y, m - 1, d, h, min).getTime();
const NOW = at(12, 2, 15, 30); // a wednesday

test("stampLabel reads today, yesterday, this week, then a date", () => {
  expect(stampLabel(at(12, 2, 9, 5), NOW)).toBe("09:05");
  expect(stampLabel(at(12, 1, 21, 40), NOW)).toBe("yesterday 21:40");
  expect(stampLabel(at(11, 30, 8, 0), NOW)).toBe("mon 08:00");
  expect(stampLabel(at(11, 20, 18, 3), NOW)).toBe("20 nov 18:03");
  expect(stampLabel(at(12, 24, 10, 0, 2025), NOW)).toBe("24 dec 2025 10:00");
});

test("stampsFor marks the oldest item, pauses and new days", () => {
  const times = [
    at(12, 2, 15, 0), // same sitting as the next
    at(12, 2, 14, 50), // after a long pause
    at(12, 2, 9, 0), // new day
    at(12, 1, 23, 59),
  ];
  expect(stampsFor(times, NOW)).toEqual([null, "14:50", "09:00", "yesterday 23:59"]);
});

test("a pause just under the gap stays in the sitting", () => {
  const t = at(12, 2, 12, 0);
  expect(stampsFor([t + SITTING_GAP_MS - 1, t], NOW)).toEqual([null, "12:00"]);
  expect(stampsFor([t + SITTING_GAP_MS, t], NOW)).toEqual(["12:45", "12:00"]);
});

test("empty in, empty out", () => {
  expect(stampsFor([], NOW)).toEqual([]);
});
