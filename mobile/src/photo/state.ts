// Photos (photos design): the shot waiting under the lens, and the photo open over the space.
import { create } from "zustand";

/** A photo opened from its stamp: where the stamp was (window coordinates), so it can fly out and back. */
export type Opened = {
  msgId: string;
  from: { x: number; y: number; w: number; h: number };
  tilt: number;
  /** width / height of the photo, once the stamp has loaded it (else 1). */
  aspect: number;
  /** A soft tint of the sender's color, for the bloom behind it. */
  color: string;
};

/** A local image: a fresh shot from the lens, or one from the gallery. */
export type Source = { id: string; uri: string; w: number; h: number };

type PhotoState = {
  /** The last shot from the lens, until it's sent or the lens closes for good. */
  shot: Source | null;
  /** The message whose photo is open large (photos design §3). */
  viewing: Opened | null;
  setShot: (s: Source | null) => void;
  view: (o: Opened | null) => void;
};

export const usePhoto = create<PhotoState>((set) => ({
  shot: null,
  viewing: null,
  setShot: (shot) => set({ shot }),
  view: (viewing) => set({ viewing }),
}));
