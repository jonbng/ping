// Where every blob sits in each state of the single space (spec §5.2, prototype `layout()`).
// Pure: the numbers are blob centers in a 320 × 660 design space, scaled to the screen.
import type { Mode } from "../state/store";

export type Spot = { x: number; y: number; size: number };
export type Layout = Record<string, Spot>;

/** Key used for your own blob. Friend ids are uuids, so it can't collide. */
export const ME = "me";

const DESIGN_W = 320;
const DESIGN_H = 660;

/** Field slots by recency: most recent friend first (prototype `spots`). */
const SLOTS: readonly Spot[] = [
  { x: 160, y: 292, size: 120 },
  { x: 74, y: 176, size: 84 },
  { x: 248, y: 190, size: 88 },
  { x: 250, y: 392, size: 78 },
  { x: 72, y: 404, size: 76 },
  { x: 162, y: 508, size: 62 },
  { x: 158, y: 96, size: 54 },
];

const EXTRA_SIZE = 44;
/**
 * Friends 8+ (size 44). Precomputed once: a 2 px grid over the y 120–560 band, sorted by distance
 * from (160, 340), taking each point that stays ≥ 16 px clear of the slots, your corner blob and
 * the extras already taken. Friends past the end of this list are not drawn in the field.
 */
const EXTRAS: readonly [number, number][] = [
  [160, 390], [68, 328], [256, 314], [190, 442], [64, 268], [160, 194], [100, 476],
  [288, 262], [244, 470], [38, 472], [228, 530], [98, 536], [294, 504], [38, 532],
];

const ME_CORNER: Spot = { x: 286, y: 40, size: 30 };
/** Your blob as the camera (photos design §2.1). */
export const LENS: Spot = { x: 160, y: 236, size: 214 };
const FOCUSED: Spot = { x: 160, y: 136, size: 140 };
const ME_CENTER: Partial<Record<Mode, Spot>> = {
  me: { x: 160, y: 196, size: 150 },
  // Your Ping code is drawn round your blob (pingcode/geometry: blob 86 of a 235-wide code).
  add: { x: 160, y: 178, size: 92 },
  // Scanning: your blob is the camera, like the photo lens.
  scan: { x: 160, y: 214, size: 214 },
  edit: { x: 160, y: 156, size: 130 },
  name: { x: 160, y: 220, size: 120 },
  make: { x: 160, y: 156, size: 130 },
  sound: { x: 160, y: 146, size: 120 },
  editSound: { x: 160, y: 146, size: 120 },
  safety: { x: 160, y: 150, size: 110 },
};

const ROW_Y = 610;
const ROW_LEFT = 14;
const ROW_RIGHT = 306;
const ROW_MAX = 10;
const ROW_SIZE = 32;
const ROW_MIN_SIZE = 24;
const ROW_GAP = 4;

/** The bottom row (focus / me / edit): up to 10 friends, evenly spaced, shrinking to fit. */
function row(ids: string[], out: Layout) {
  const shown = ids.slice(0, ROW_MAX);
  if (!shown.length) return;
  const gap = (ROW_RIGHT - ROW_LEFT) / shown.length;
  const size = Math.max(ROW_MIN_SIZE, Math.min(ROW_SIZE, gap - ROW_GAP));
  shown.forEach((id, i) => {
    out[id] = { x: ROW_LEFT + gap * (i + 0.5), y: ROW_Y, size };
  });
}

/**
 * Blob centers + sizes for a state. Key `"me"` is you; a friend missing from the result is hidden
 * (name/make/safety, beyond the field's capacity, or beyond the 10-friend row).
 */
export function layout(
  mode: Mode,
  order: string[],
  focusedId: string | null,
  screen: { w: number; h: number },
): Layout {
  const out: Layout = {};
  const focused = mode === "focus" && focusedId !== null && order.includes(focusedId) ? focusedId : null;
  const effective: Mode = mode === "focus" && !focused ? "field" : mode;

  if (effective === "field" || effective === "lens") {
    // Photos (photos design §2): in the lens your blob is the camera, in the middle; the field stays behind it.
    out[ME] = effective === "lens" ? LENS : ME_CORNER;
    order.forEach((id, i) => {
      if (i < SLOTS.length) out[id] = SLOTS[i];
      else {
        const p = EXTRAS[i - SLOTS.length];
        if (p) out[id] = { x: p[0], y: p[1], size: EXTRA_SIZE };
      }
    });
  } else if (effective === "focus") {
    out[ME] = ME_CORNER;
    out[focused!] = FOCUSED;
    row(order.filter((id) => id !== focused), out);
  } else {
    out[ME] = ME_CENTER[effective]!;
    if (effective !== "name" && effective !== "make" && effective !== "sound" && effective !== "safety") row(order, out);
  }

  const sx = screen.w / DESIGN_W;
  const sy = screen.h / DESIGN_H;
  const scaled: Layout = {};
  for (const [id, s] of Object.entries(out)) scaled[id] = { x: s.x * sx, y: s.y * sy, size: s.size * sx };
  return scaled;
}

// ---------- live talk: the call (live talk design, "sit next to them") ----------

/**
 * Holding a friend who is here: where your own blob drops down to wait beside them (unscaled design units
 * in, screen units out). Toward the middle of the screen from the friend, a little below, kept on screen.
 */
export function seatBeside(friend: Spot, screen: { w: number; h: number }): Spot {
  const sx = screen.w / DESIGN_W;
  const sy = screen.h / DESIGN_H;
  const f = { x: friend.x / sx, y: friend.y / sy, size: friend.size / sx };
  const size = Math.max(64, Math.min(96, f.size * 0.8));
  const side = f.x <= DESIGN_W / 2 ? 1 : -1;
  let x = f.x + side * (f.size * 0.35 + size * 0.45);
  let y = f.y + f.size * 0.5 + size * 0.55 + 8;
  const m = 10;
  x = Math.min(DESIGN_W - size / 2 - m, Math.max(size / 2 + m, x));
  y = Math.min(DESIGN_H - size / 2 - 56, Math.max(size / 2 + 70, y));
  return { x: x * sx, y: y * sy, size: size * sx };
}

/** Who is locked in on a call: both of you, only you, or only them (you're invited). */
export type CallWho = "both" | "me" | "them";

/**
 * On a call: just the two of you, side by side near the top, the transcript below. Both locked in, you
 * touch; otherwise whoever isn't locked in sits a little apart and smaller.
 */
export function callLayout(friendId: string, who: CallWho, screen: { w: number; h: number }): Layout {
  const sx = screen.w / DESIGN_W;
  const sy = screen.h / DESIGN_H;
  const s = (x: number, y: number, size: number): Spot => ({ x: x * sx, y: y * sy, size: size * sx });
  if (who === "both") return { [friendId]: s(108, 150, 116), [ME]: s(212, 150, 116) };
  if (who === "me") return { [friendId]: s(92, 156, 102), [ME]: s(224, 150, 116) };
  return { [friendId]: s(96, 150, 116), [ME]: s(228, 156, 102) };
}

/** Where the call's transcript sits: under the two blobs, down to just above the hint line. */
export function callTranscriptBand(screen: { w: number; h: number }): { top: number; bottom: number } {
  const sy = screen.h / DESIGN_H;
  return { top: 250 * sy, bottom: 600 * sy };
}
