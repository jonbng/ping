// Sending a photo (photos design §2.5, §4): shrink it to a JPEG of at most MAX_SIDE, then PUT it to the relay,
// with the message it goes with (something was said over it) or on its own.
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { showStatus } from "../space/StatusPill";
import { api } from "../state/session";
import { useStore } from "../state/store";
import type { Source } from "./state";

const MAX_SIDE = 1600;
const QUALITY = 0.8;

/** Ids for photos sent on their own: the relay accepts [A-Za-z0-9_-]{1,64}. */
export function newPhotoId(): string {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
}

async function toJpeg(src: Source): Promise<string> {
  const ctx = ImageManipulator.manipulate(src.uri);
  const big = Math.max(src.w, src.h);
  if (big > MAX_SIDE) ctx.resize(src.w >= src.h ? { width: MAX_SIDE } : { height: MAX_SIDE });
  const img = await ctx.renderAsync();
  const out = await img.saveAsync({ compress: QUALITY, format: SaveFormat.JPEG });
  return out.uri;
}

/** In the background; a failure is a pill. */
export async function sendPhoto(src: Source, to: string, msgId: string | null): Promise<void> {
  try {
    const jpeg = await toJpeg(src);
    await api.uploadPhoto(msgId ?? newPhotoId(), to, jpeg);
    const s = useStore.getState();
    // A talk already says "sent to …"; a photo on its own says it here (unless their thread is open).
    if (!msgId && !(s.mode === "focus" && s.focusedId === to)) {
      const name = s.friends.find((f) => f.id === to)?.name ?? "";
      showStatus(`photo to ${name}`, 1400);
    }
  } catch (e) {
    console.warn("photo send failed", e);
    showStatus("couldn't send the photo");
  }
}
