const reloadKey = "mediwise-reload";
const quietErrors = new WeakSet<object>();
let quietLoads = 0;

/** A failed background import must not reload the page and discard what the user is typing. */
export async function runQuietLoad(load: () => Promise<unknown>) {
  quietLoads++;
  try {
    await load();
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
 * The key holds the running entry URL, so a reload that brings the same build back stops at the error screen instead of looping. The error is not prevented, so TanStack Router keeps the old page until the reload starts. Vite emits it before the import rejects, so a pending quiet load delays the decision by one task.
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
