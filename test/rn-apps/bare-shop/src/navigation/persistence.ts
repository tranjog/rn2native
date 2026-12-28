import { storage } from "../storage";

// React Navigation's state-persistence recipe: the screen stack, saved on each change and restored on launch.
export const PERSISTENCE_KEY = "NAVIGATION_STATE_V1";

export const saveNavigationState = (state: unknown) => storage.set(PERSISTENCE_KEY, JSON.stringify(state));

export const restoreNavigationState = () => {
  const saved = storage.getString(PERSISTENCE_KEY);
  return saved ? JSON.parse(saved) : undefined;
};
