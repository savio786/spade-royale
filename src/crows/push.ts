// Crows Haven notifications (owner request 2026-12-05): "your daily gift is ready", "free spin ready", last week's
// leaderboard reward, and "someone joined your table / your game is starting". Standard Web Push: the browser makes a
// private address for this device, the Crows Haven game server sends to it. Works in Chrome, Edge, Firefox and Safari on
// computers and Android; on iPhone/iPad only once the game is added to the Home Screen (Apple's rule).
import { useEffect, useState } from 'react';
import { profile, dailyState } from '../lib/profile';
import { alreadyInstalled } from '../lib/device';
import { crowsServer } from './online';
import { deviceSecret } from './CrowsRanking';

export type PushPrefs = { gift: boolean; spin: boolean; week: boolean; table: boolean };
export const DEFAULT_PREFS: PushPrefs = { gift: true, spin: true, week: true, table: true };
const KEY = 'crowsPush';
const MEGA_MS = 4 * 3600e3;
type Saved = { on: boolean; prefs: PushPrefs; asked?: boolean };
const read = (): Saved => { try { return { on: false, prefs: DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return { on: false, prefs: DEFAULT_PREFS }; } };
const write = (s: Saved) => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* private mode */ } window.dispatchEvent(new Event('crowspush')); };

const isApple = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
/** what this device can do: 'ok', 'install-first' (iPhone/iPad in Safari), 'blocked' (turned off in the browser), 'none' */
export function pushSupport(): 'ok' | 'install-first' | 'blocked' | 'none' {
  if (!crowsServer()) return 'none';
  const has = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  if (!has) return isApple() && !alreadyInstalled() ? 'install-first' : 'none';
  if (Notification.permission === 'denied') return 'blocked';
  return 'ok';
}

/** when to remind: the gift (next local midnight once collected; in 3 hours if it's waiting) and the free spin */
function times() {
  const p = profile.get(), now = Date.now();
  const hourUp = (t: number) => Math.ceil(t / 3600e3) * 3600e3;
  const midnight = new Date(); midnight.setHours(24, 1, 0, 0);
  const nextGift = dailyState(p).can ? hourUp(now + 3 * 3600e3) : midnight.getTime();
  const spinAt = p.lastSpin + MEGA_MS;
  const nextSpin = spinAt > now ? spinAt : hourUp(now + 3 * 3600e3);
  return { nextGift, nextSpin, tz: new Date().getTimezoneOffset() };
}

async function post(path: string, body: object, keepalive = false) {
  const base = crowsServer(), secret = deviceSecret();
  if (!base || !secret) throw new Error('The game server can’t be reached right now.');
  const r = await fetch(base + path, { method: 'POST', keepalive, headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ pid: profile.get().id, secret, ...body }) });   // plain text: Safari allows it without asking the server first
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.message || 'Something went wrong — please try again.');
  return j;
}
const keyBytes = (b64: string) => Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));

/** Turn notifications on (asks the browser's permission — call it from a tap). */
export async function enablePush(prefs: PushPrefs = read().prefs): Promise<void> {
  const support = pushSupport();
  if (support === 'install-first') throw new Error('On iPhone and iPad, add Crows Haven to your Home Screen first (Share → Add to Home Screen), then turn notifications on in the game there.');
  if (support === 'blocked') throw new Error('Notifications are blocked for this site. Allow them in your browser’s site settings, then try again.');
  if (support !== 'ok') throw new Error('This browser can’t show notifications.');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error(perm === 'denied' ? 'Notifications are blocked for this site. Allow them in your browser’s site settings, then try again.' : 'Notifications weren’t turned on.');
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await (await fetch(crowsServer() + '/push/key')).json() as { publicKey: string };
  let sub = await reg.pushManager.getSubscription();
  if (sub && sub.options.applicationServerKey) {
    const cur = new Uint8Array(sub.options.applicationServerKey);
    const want = keyBytes(publicKey);
    if (cur.length !== want.length || cur.some((b, i) => b !== want[i])) { await sub.unsubscribe(); sub = null; }
  }
  sub = sub ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  await post('/push/subscribe', { sub: sub.toJSON(), prefs, ...times() });
  write({ ...read(), on: true, prefs, asked: true });
}

/** Turn notifications off on this device. */
export async function disablePush(): Promise<void> {
  write({ ...read(), on: false, asked: true });
  try { const reg = await navigator.serviceWorker.ready; await (await reg.pushManager.getSubscription())?.unsubscribe(); } catch { /* fine */ }
  try { await post('/push/unsubscribe', {}); } catch { /* the server forgets unused ones anyway */ }
}

export async function setPushPrefs(prefs: PushPrefs) {
  write({ ...read(), prefs });
  if (read().on) await post('/push/schedule', { prefs, ...times() });
}

/** Tell the server when the next gift and spin are due (after collecting them, and when the game is put away). */
export function syncPush(keepalive = false) {
  const s = read();
  if (!s.on || pushSupport() !== 'ok' || Notification.permission !== 'granted') return;
  void post('/push/schedule', { prefs: s.prefs, ...times() }, keepalive).catch(() => {});
}
/** "Remind me?" was answered (yes or no): don't offer again. */
export const markPushAsked = () => write({ ...read(), asked: true });
/** Offer the reminder once, where it makes sense (after collecting the daily gift). */
export const shouldOfferPush = () => !read().asked && !read().on && pushSupport() === 'ok';

export function usePush() {
  const [s, setS] = useState(read);
  useEffect(() => { const h = () => setS(read()); window.addEventListener('crowspush', h); return () => window.removeEventListener('crowspush', h); }, []);
  return { ...s, support: pushSupport() };
}

/** Keep the reminders up to date: once when the game opens and whenever it's put away. */
export function startPushSync() {
  syncPush();
  document.addEventListener('visibilitychange', () => { if (document.hidden) syncPush(true); });
}
