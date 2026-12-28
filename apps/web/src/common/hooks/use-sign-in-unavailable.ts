import { useSyncExternalStore } from "react";
import { createListeners } from "@/common/utils/listeners";

const { subscribe, notify } = createListeners();
let message: string | undefined;
let clears = 0;

export const signInUnavailable = {
  get: () => message,
  clearCount: () => clears,
  set(detail: string | undefined) {
    if (detail === undefined) clears++;
    if (message === detail) return;
    message = detail;
    notify();
  },
};

export function useSignInUnavailable() {
  return useSyncExternalStore(subscribe, signInUnavailable.get);
}
