import { AsyncLocalStorage } from "node:async_hooks";

export const userLookupSignal = new AsyncLocalStorage<AbortSignal>();

export function withUserLookupTimeout<T>(read: () => Promise<T>) {
  return userLookupSignal.run(AbortSignal.timeout(60_000), read);
}
