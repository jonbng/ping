// Blobs wobble while a sound ID plays (the wobble rule: motion only for real audio). Your own sound moves your
// blob ([meLevel]); a friend's moves theirs through the same path as their voice.
import { useEffect } from "react";
import { withTiming, type SharedValue } from "react-native-reanimated";
import * as Walkie from "../../modules/expo-walkie-service/src";
import { displayLevel } from "../talk/levels";
import { showVoiceLevel } from "../talk/useTalk";

export function useSoundLevels(meLevel: SharedValue<number>): void {
  useEffect(() => {
    const sub = Walkie.addListener("onLevel", (e) => {
      if (e.role !== "sound") return;
      if (e.friendId) showVoiceLevel(e.friendId, e.level);
      else meLevel.value = withTiming(displayLevel(e.level), { duration: 60 });
    });
    return () => sub.remove();
  }, [meLevel]);
}
