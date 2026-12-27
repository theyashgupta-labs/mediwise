const maxShareAgeMs = 10 * 60 * 1000;
const shareCache = "mediwise-share";
const shareKey = "/share-target/files";

/** Keeps only `shared=1` on the upload page URL, the flag `sw.js` sets after a share. */
export function validateUploadSearch(search: Record<string, unknown>): { shared?: 1 } {
  return search.shared === 1 || search.shared === "1" ? { shared: 1 } : {};
}

async function freshShare(response: Response) {
  const form = await response.formData();
  const age = Date.now() - Number(form.get("sharedAt"));
  return age >= 0 && age <= maxShareAgeMs ? form : null;
}

export async function clearSharedFiles() {
  if ("caches" in globalThis) await caches.delete(shareCache);
}

/** Startup cleanup runs before the upload page can warn about an unparseable share. */
export async function clearExpiredShare() {
  if (!("caches" in globalThis)) return;
  const response = await caches.match(shareKey, { cacheName: shareCache });
  if (!response) return;
  const keep = await freshShare(response).catch(
    () => "location" in globalThis && /shared(=|%3D)1/i.test(location.search),
  );
  if (!keep) await clearSharedFiles();
}

/**
 * Returns readable files from the last ten minutes and flags any read failure.
 *
 * @remarks
 * A share with no valid `sharedAt` counts as expired. Both share writers must use the same cache name, key and field.
 */
export async function takeSharedFiles() {
  const files: File[] = [];
  let unreadable = false;
  if (!("caches" in globalThis)) return { files, unreadable };
  try {
    const response = await caches.match(shareKey, { cacheName: shareCache });
    await clearSharedFiles().catch(() => undefined);
    if (!response) return { files, unreadable };
    const form = await freshShare(response);
    for (const file of form?.getAll("files") ?? []) {
      if (!(file instanceof File)) continue;
      try {
        const firstByte = await file.slice(0, 1).arrayBuffer();
        if (firstByte.byteLength > 0) files.push(file);
        else unreadable = true;
      } catch {
        unreadable = true;
      }
    }
  } catch {
    unreadable = true;
  }
  return { files, unreadable };
}
