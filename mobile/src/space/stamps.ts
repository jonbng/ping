// Time stamps between bubbles in a thread: one over the first message of each sitting, i.e. after a pause
// or on a new day. Pure; local time; lowercase like the rest of the app.

/** A pause at least this long starts a new sitting (and a new stamp). */
export const SITTING_GAP_MS = 45 * 60_000;

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const hm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** "14:05" today, "yesterday 21:40", "mon 09:12" this week, else "3 dec 09:12" (with the year if not this one). */
export function stampLabel(ts: number, now: number): string {
  const d = new Date(ts);
  const n = new Date(now);
  const days = Math.round((dayStart(n) - dayStart(d)) / 86_400_000);
  if (days <= 0) return hm(d);
  if (days === 1) return `yesterday ${hm(d)}`;
  if (days < 7) return `${DAYS[d.getDay()]} ${hm(d)}`;
  const year = d.getFullYear() === n.getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year} ${hm(d)}`;
}

/**
 * For start times newest first (the inverted thread): the stamp to draw above each item, or null.
 * The oldest loaded item always gets one; others when they follow a pause or start a new day.
 */
export function stampsFor(times: readonly number[], now: number): (string | null)[] {
  return times.map((t, i) => {
    const older = times[i + 1];
    if (older === undefined) return stampLabel(t, now);
    const newDay = dayStart(new Date(t)) !== dayStart(new Date(older));
    return newDay || t - older >= SITTING_GAP_MS ? stampLabel(t, now) : null;
  });
}
