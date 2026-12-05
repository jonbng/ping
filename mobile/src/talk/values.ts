// One stable SharedValue per user for the live wobble (`level`) and the "getting ready" squeeze.
// Module-level so the event listeners and the blobs share them; never per-frame values in zustand.
import { makeMutable, type SharedValue } from "react-native-reanimated";

const levels = new Map<string, SharedValue<number>>();
const squeezes = new Map<string, SharedValue<number>>();

function get(map: Map<string, SharedValue<number>>, id: string): SharedValue<number> {
  let v = map.get(id);
  if (!v) {
    v = makeMutable(0);
    map.set(id, v);
  }
  return v;
}

export const levelFor = (userId: string): SharedValue<number> => get(levels, userId);
export const squeezeFor = (userId: string): SharedValue<number> => get(squeezes, userId);
