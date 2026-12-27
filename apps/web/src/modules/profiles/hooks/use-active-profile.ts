import { useSyncExternalStore } from "react";
import { useT } from "@/common/hooks/use-locale";
import type { Profile } from "../types";
import { ensureProfiles, useProfiles } from "./use-profiles";
import { tryStorage } from "@/common/utils/try-storage";

const storageKey = "activeProfileId";
const listeners = new Set<() => void>();
let unsaved: string | null = null;

/**
 * Reads the stored active profile id.
 *
 * @remarks
 * Storage can throw in private windows, so the last choice is then kept in memory for this tab.
 */
function readStoredId() {
  try {
    return localStorage.getItem(storageKey);
  } catch {
    return unsaved;
  }
}

export function setActiveProfileId(id: string) {
  unsaved = id;
  tryStorage(() => localStorage.setItem(storageKey, id), undefined);
  listeners.forEach((listener) => listener());
}

function activeProfile(list: Profile[], storedId: string | null) {
  return list.find((p) => p.id === storedId) ?? list.find((p) => p.isSelf);
}

export async function loadActiveProfile() {
  const list = await ensureProfiles();
  return activeProfile(list, readStoredId());
}

/**
 * Returns the profile every feature is scoped to, and a setter shared by every caller.
 *
 * @remarks
 * Falls back to the self profile when nothing is stored or the stored profile was removed.
 */
export function useActiveProfile() {
  const t = useT();
  const profiles = useProfiles();
  const storedId = useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, readStoredId);
  const list = profiles.data ?? [];
  const profile = activeProfile(list, storedId);
  const profileError =
    !profile && !profiles.isPending
      ? { message: t.profiles.page.loadError, onRetry: () => profiles.refetch() }
      : undefined;
  return { profile, profiles: list, profileError, setActiveProfileId };
}
