import type { Session } from "@supabase/auth-js";
import { useSyncExternalStore } from "react";
import { createListeners } from "@/common/utils/listeners";
import {
  defaultLocale,
  intlTag,
  isLocale,
  loadHindi,
  type Locale,
  messages,
} from "@/config/messages";
import { queryClient } from "@/config/query-client";
import { supabase } from "@/lib/supabase";
import { tryStorage } from "@/common/utils/try-storage";

const storageKey = "locale";
const pendingOwnerKey = "locale.pendingOwner";
const pendingKey = (userId: string) => `locale.pending.${userId}`;
const { subscribe, notify } = createListeners();
let current: Locale = defaultLocale;
let preference: Locale | undefined;
let activeUserId: string | undefined;
let saveFailed = false;
let accountSave = Promise.resolve();
let accountLocaleReady = Promise.resolve();

/**
 * Reads the stored locale, falling back to English.
 *
 * @remarks
 * Storage can throw in private windows, so a failure means the default.
 */
function readLocale(): Locale {
  const stored = tryStorage(() => localStorage.getItem(storageKey), null);
  return isLocale(stored) ? stored : defaultLocale;
}

/** The router may already have removed a landing language from the URL before React starts. */
export function initializeLocale() {
  return applyLocale(preference ?? readLocale());
}

export function getLocale() {
  return current;
}

function rememberLocale(locale: Locale, pendingOwner?: string) {
  preference = locale;
  tryStorage(() => {
    localStorage.setItem(storageKey, locale);
    if (pendingOwner) localStorage.setItem(pendingOwnerKey, pendingOwner);
    else localStorage.removeItem(pendingOwnerKey);
  }, undefined);
}

/**
 * Keep the visible language unchanged until its catalog is ready.
 *
 * @remarks
 * Invalidation keeps some requests running, so cancel all first or old-language text can stay fresh.
 * `index.html` sets `lang` from the same storage key before first paint.
 */
async function applyLocale(requested: Locale) {
  preference = requested;
  let locale = requested;
  if (locale === "hi") {
    try {
      await loadHindi();
    } catch {
      locale = defaultLocale;
    }
  }
  if (requested !== preference) return;
  const changed = current !== locale;
  current = locale;
  if (changed) {
    void queryClient.cancelQueries();
    void queryClient.invalidateQueries();
  }
  document.documentElement.lang = locale;
  notify();
}

/**
 * Switches the language on this device and saves it to the account when signed in.
 *
 * @remarks
 * The account copy lives in Supabase `user_metadata`, so another device picks it up at sign-in without a migration.
 */
export async function setLocale(locale: Locale) {
  rememberLocale(locale);
  saveFailed = false;
  accountSave = accountSave.then(() => saveAccountLocale(locale));
  await Promise.all([applyLocale(locale), accountSave]);
  return getLocaleSaveError();
}

async function saveAccountLocale(locale: Locale, session?: Session) {
  let userId = session?.user.id ?? activeUserId;
  try {
    if (!session) {
      const { data, error } = await supabase.auth.getSession();
      userId = data.session?.user.id ?? userId;
      if (error) throw error;
      if (!data.session) return;
      session = data.session;
    }
    if (preference !== locale) return;
    const { user } = session;
    if (user.user_metadata.locale !== locale) {
      const { error } = await supabase.auth.updateUser({ data: { locale } });
      if (error) throw error;
    }
    if (preference !== locale) return;
    tryStorage(() => {
      localStorage.removeItem(pendingKey(user.id));
      if (localStorage.getItem(pendingOwnerKey) === user.id) {
        localStorage.removeItem(pendingOwnerKey);
      }
    }, undefined);
    saveFailed = false;
  } catch {
    if (preference !== locale) return;
    if (userId) {
      const key = pendingKey(userId);
      tryStorage(() => localStorage.setItem(key, locale), undefined);
      rememberLocale(locale, userId);
    }
    saveFailed = true;
  }
  notify();
}

function getLocaleSaveError() {
  return saveFailed ? getT().common.localeSaveError : undefined;
}

export function useLocaleSaveError() {
  return useSyncExternalStore(subscribe, getLocaleSaveError, getLocaleSaveError);
}

/**
 * Adopts a supported `lang` search parameter as the device locale and removes it from the URL.
 *
 * @remarks
 * The landing is another origin and cannot share `localStorage`, so its links carry the choice as `?lang=`.
 * It only sets the device value, so `syncLocale` still lets the account value win after sign-in.
 */
export function adoptLangParam(url: URL) {
  const lang = url.searchParams.get("lang");
  if (!isLocale(lang)) return false;
  url.searchParams.delete("lang");
  rememberLocale(lang);
  return true;
}

/**
 * Reconciles this device with the account after sign-in.
 *
 * @remarks
 * Only the account that made an unsaved choice can retry it.
 */
export async function syncLocale(session: Session | null) {
  const userId = session?.user.id;
  if (activeUserId !== userId && saveFailed) {
    saveFailed = false;
    notify();
  }
  activeUserId = userId;
  if (!session || !userId) return;
  const pending = tryStorage(() => localStorage.getItem(pendingKey(userId)), null);
  const owner = tryStorage(() => localStorage.getItem(pendingOwnerKey), null);
  const saved: unknown = session.user.user_metadata.locale;
  const device = owner && owner !== userId ? defaultLocale : (preference ?? readLocale());
  const locale = isLocale(pending) ? pending : isLocale(saved) ? saved : device;
  if (locale !== preference || locale !== current) {
    rememberLocale(locale, isLocale(pending) ? userId : undefined);
    accountLocaleReady = applyLocale(locale);
  }
  if (isLocale(pending) || (!isLocale(saved) && locale !== defaultLocale)) {
    accountSave = accountSave.then(() => {
      if (activeUserId === userId) return saveAccountLocale(locale, session);
    });
    await accountSave;
  }
  await accountLocaleReady;
}

export function waitForAccountLocale() {
  return accountLocaleReady;
}

export function useLocale() {
  return useSyncExternalStore(subscribe, getLocale, getLocale);
}

export function useT() {
  return messages[useLocale()];
}

/**
 * Returns the message tree of the active locale outside React, such as in a toast or a schema.
 *
 * @remarks
 * Call it when the text is shown, not at module load, so a later switch takes effect.
 */
export function getT() {
  return messages[getLocale()];
}

export function getIntlTag() {
  return intlTag(getLocale());
}
