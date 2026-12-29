const reloadKey = "mediwise-reload";
const quietErrors = new WeakSet<object>();
let quietLoads = 0;

/** A failed background import must not reload the page and discard what the user is typing. */
export async function runQuietLoad<T>(load: () => Promise<T>) {
  quietLoads++;
  try {
    return await load();
  } catch (error) {
    if (typeof error === "object" && error !== null) quietErrors.add(error);
    throw error;
  } finally {
    quietLoads--;
  }
}

/**
 * Reloads the page once per build when a code file fails to load, so the tab gets the files of the latest deploy.
 *
 * @remarks
 * Vite emits the error before the import rejects, so a pending quiet load delays the decision by one task.
 */
export function reloadForNewBuild(event?: Event & { payload?: unknown }) {
  if (quietLoads === 0) {
    reloadOnce();
    return;
  }
  const payload = event?.payload;
  setTimeout(() => {
    if (typeof payload === "object" && payload !== null && quietErrors.has(payload)) return;
    reloadOnce();
  }, 0);
}

function reloadOnce() {
  if (navigator.onLine === false && !navigator.serviceWorker?.controller) return;
  try {
    if (sessionStorage.getItem(reloadKey) === import.meta.url) return;
    sessionStorage.setItem(reloadKey, import.meta.url);
  } catch {
    return;
  }
  location.reload();
}
