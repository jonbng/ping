// Photos (photos design): the shot waiting under the lens, and the photo open over the space.
import { create } from "zustand";

/** A local image: a fresh shot from the lens, or one from the gallery. */
export type Source = { id: string; uri: string; w: number; h: number };

type PhotoState = {
  /** The last shot from the lens, until it's sent or the lens closes for good. */
  shot: Source | null;
  /** The message whose photo is open large (photos design §3). */
  viewing: string | null;
  setShot: (s: Source | null) => void;
  view: (msgId: string | null) => void;
};

export const usePhoto = create<PhotoState>((set) => ({
  shot: null,
  viewing: null,
  setShot: (shot) => set({ shot }),
  view: (viewing) => set({ viewing }),
}));
