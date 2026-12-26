import { getT } from "@/common/hooks/use-locale";

const maxShareAgeMs = 10 * 60 * 1000;
const shareCache = "mediwise-share";
const shareKey = "/share-target/files";

/** Keeps only `shared=1` on the upload page URL, the flag `sw.js` sets after a share. */
export function validateUploadSearch(search: Record<string, unknown>): { shared?: 1 } {
  return search.shared === 1 || search.shared === "1" ? { shared: 1 } : {};
}

async function freshShare(response: Response) {
  const form = await response.formData().catch(() => null);
  const age = Date.now() - Number(form?.get("sharedAt"));
  return age >= 0 && age <= maxShareAgeMs ? form : null;
}

export async function clearSharedFiles() {
  if ("caches" in globalThis) await caches.delete(shareCache);
}

export async function clearExpiredShare() {
  if (!("caches" in globalThis)) return;
  const response = await caches.match(shareKey, { cacheName: shareCache });
  if (response && !(await freshShare(response))) await clearSharedFiles();
}

/**
 * Removes the cached share and returns only files shared in the last ten minutes.
 *
 * @remarks
 * A share with no valid `sharedAt` counts as expired. Both share writers must use the same cache name, key and field.
 */
export async function takeSharedFiles(): Promise<File[]> {
  if (!("caches" in globalThis)) return [];
  const response = await caches.match(shareKey, { cacheName: shareCache });
  await clearSharedFiles();
  if (!response) return [];
  const form = await freshShare(response);
  return form?.getAll("files").filter((file) => file instanceof File) ?? [];
}

/** Tells the user how many shared files we added and what to do next. */
export function sharedFilesLine(count: number) {
  return getT().reports.upload.shared(count);
}
