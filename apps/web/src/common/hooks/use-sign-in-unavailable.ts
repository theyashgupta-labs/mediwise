import { useSyncExternalStore } from "react";
import { createListeners } from "@/common/utils/listeners";

const { subscribe, notify } = createListeners();
let message: string | undefined;

export const signInUnavailable = {
  get: () => message,
  set(detail: string | undefined) {
    if (message === detail) return;
    message = detail;
    notify();
  },
};

export function useSignInUnavailable() {
  return useSyncExternalStore(subscribe, signInUnavailable.get);
}
