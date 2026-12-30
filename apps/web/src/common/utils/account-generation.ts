import { getT } from "@/common/hooks/use-locale";
import { tryStorage } from "./try-storage";

let account = new AbortController();
export let accountOwner: string | null | undefined;

export function storedUserId(value: string | null) {
  if (!value) return;
  const id: unknown = tryStorage(() => JSON.parse(value)?.user?.id, undefined);
  return typeof id === "string" && id ? id : undefined;
}

export function identifyAccount(id: string) {
  accountOwner ??= id;
}

export class AccountChangedError extends Error {
  override name = "AccountChangedError";

  constructor(message = getT().common.requestFailed) {
    super(message);
  }
}

export function startNewAccount(id?: string | null, paused = false) {
  if (id === null && !accountOwner && !paused && !account.signal.aborted) {
    accountOwner = null;
    return;
  }
  const previous = account;
  account = new AbortController();
  accountOwner = id;
  if (paused) account.abort();
  previous.abort();
}

export function watchAccount() {
  const { signal } = account;
  const signedOut = accountOwner === null;
  function check(id?: string) {
    if (
      signal.aborted ||
      (id && (signedOut || (accountOwner !== undefined && id !== accountOwner)))
    ) {
      throw new AccountChangedError();
    }
    if (id) identifyAccount(id);
  }
  return { check, signal };
}
