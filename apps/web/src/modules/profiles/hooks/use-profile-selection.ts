import { useSyncExternalStore } from "react";
import { tryStorage } from "@/common/utils/try-storage";
import type { Profile } from "../types";
import { ensureProfiles } from "./use-profiles";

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

export function useProfileSelection(list: Profile[]) {
  const storedId = useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, readStoredId);
  return activeProfile(list, storedId);
}
