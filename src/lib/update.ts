/** Throw away the saved copy of the game (and its service worker) and load the newest version straight from the server.
 *  Used when a phone keeps showing an old version, and by the "Reload the game" button on a stuck connecting screen. */
export async function freshReload(): Promise<void> {
  try { for (const k of await caches.keys()) await caches.delete(k); } catch { /* no cache support */ }
  try { for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); } catch { /* no service worker */ }
  location.reload();
}
