import { ApiError, type Api } from "../api/client";
import { RELAY_URL, SECRET } from "../config";
import type { Identity } from "./identity";
import { useStore } from "./store";

export interface WalkieLike {
  configure(cfg: {
    relayUrl: string;
    deviceId: string;
    secret: string;
    displayName: string;
    token: string;
  }): Promise<void>;
}

export type BootDeps = {
  api: Pick<Api, "me" | "friends">;
  identity: {
    load: () => Promise<Identity | null>;
    clear: () => Promise<void>;
  };
  walkie: WalkieLike;
  now?: () => number;
};

export async function boot(deps: BootDeps): Promise<"onboarding" | "ready"> {
  const id = await deps.identity.load();
  if (!id) return "onboarding";

  let me;
  try {
    me = await deps.api.me();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      await deps.identity.clear();
      useStore.getState().setMe(null);
      return "onboarding";
    }
    throw e;
  }

  await deps.walkie.configure({
    relayUrl: RELAY_URL,
    deviceId: id.id,
    secret: SECRET,
    displayName: me.name,
    token: id.token,
  });
  useStore.getState().setMe(me);
  useStore.getState().setFriends(await deps.api.friends());
  return "ready";
}
