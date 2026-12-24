// Suspended accounts and player reports (kept in the same storage as the leaderboard).
import { loadJSON, saveJSON } from './storage';
import geoip from 'geoip-country';
import fastGeo from 'fast-geoip';
import { cachedV6, lookupV6 } from './geo6';

export interface Ban { name: string; reason: string; at: number; email?: string }
export interface Report { n: number; at: number; byId: string; byName: string; targetId: string; targetName: string; reason: string; note: string }
export interface Mute { name: string; reason: string; at: number; auto?: boolean; until?: number }   // until: when a timed mute ends (none = stays until the owner turns the chat back on)
interface Store { bans: Record<string, Ban>; bannedEmails: Record<string, true>; reports: Report[]; nextReport: number; muted: Record<string, Mute>; ips?: Record<string, { ip: string; at: number }[]>; muteLevel?: Record<string, { n: number; at: number }>; devices: Record<string, string>; bannedDevices: Record<string, true> }

let store: Store = { bans: {}, bannedEmails: {}, reports: [], nextReport: 1, muted: {}, devices: {}, bannedDevices: {} };
export async function initModeration() { store = { ...store, ...(await loadJSON<Store>('moderation', store)) }; if (!store.muted) store.muted = {}; if (!store.devices) store.devices = {}; if (!store.bannedDevices) store.bannedDevices = {}; }
const save = () => saveJSON('moderation', () => store);

export const SUSPENDED_MESSAGE = 'This account has been suspended for breaking the game rules. If you think this is a mistake, contact support.';
const normEmail = (e: unknown) => String(e ?? '').trim().toLowerCase();

export const isBanned = (id: string | undefined | null) => !!id && !!store.bans[id];
export const isEmailBanned = (email: unknown) => { const e = normEmail(email); return !!e && !!store.bannedEmails[e]; };

export function ban(id: string, name: string, reason: string, email?: string | null) {
  const e = normEmail(email);
  store.bans[id] = { name, reason: String(reason || '').slice(0, 200), at: Date.now(), ...(e ? { email: e } : {}) };
  if (e) store.bannedEmails[e] = true;   // the same email can't be used for a new account
  if (store.devices[id]) store.bannedDevices[store.devices[id]] = true;   // nor a new account from the same browser
  save();
}
export function unban(id: string) {
  const b = store.bans[id];
  if (b?.email) delete store.bannedEmails[b.email];
  if (store.devices[id]) delete store.bannedDevices[store.devices[id]];
  delete store.bans[id];
  save();
}
export const listBans = () => Object.entries(store.bans).map(([id, b]) => ({ id, ...b })).sort((a, b) => b.at - a.at);

// ---- reports from players ----
const last = new Map<string, number[]>();   // reporter id -> times of recent reports
/** Returns an error message, or null when the report was saved. */
export function addReport(r: { byId: string; byName: string; targetId: string; targetName: string; reason: string; note: string }): string | null {
  const now = Date.now();
  const mine = (last.get(r.byId) ?? []).filter((t) => now - t < 24 * 3600_000);
  if (mine.length && now - mine[mine.length - 1] < 20_000) return 'Please wait a moment before sending another report.';
  if (mine.length >= 10) return 'You have sent many reports today. Please try again tomorrow.';
  // the same person reporting the same player again within 10 minutes is not saved twice
  if (store.reports.some((x) => x.byId === r.byId && x.targetId === r.targetId && now - x.at < 600_000)) return null;
  last.set(r.byId, [...mine, now]);
  store.reports.unshift({ n: store.nextReport++, at: now, ...r, reason: r.reason.slice(0, 60), note: r.note.slice(0, 300) });
  store.reports = store.reports.slice(0, 500);
  save();
  return null;
}
export const listReports = () => store.reports;
/** Everything the moderation record holds about one player (owner-only). */
export function playerModeration(id: string) {
  return { ban: store.bans[id] ?? null, mute: isMuted(id) ? store.muted[id] ?? null : null, reportsAgainst: store.reports.filter((r) => r.targetId === id).slice(0, 30), reportsMade: store.reports.filter((r) => r.byId === id && r.byId !== 'system').length, ips: (store.ips?.[id] ?? []).slice(0, 8) };
}
export function dismissReport(n: number) { store.reports = store.reports.filter((r) => r.n !== n); save(); }

// ---- chat muting ----
export const MUTED_MESSAGE = 'Your chat has been turned off for breaking the game rules. You can still play.';
/** Timed chat mutes grow with each repeat: 10 minutes, then 1 hour, then 1 day (the level starts over after 30 quiet days). */
export const MUTE_STEPS_MS = [10 * 60_000, 60 * 60_000, 24 * 3600_000];
const LEVEL_MEMORY_MS = 30 * 24 * 3600_000;
export const isMuted = (id: string | undefined | null) => {
  const m = id ? store.muted[id] : undefined;
  if (!id || !m) return false;
  if (m.until && Date.now() >= m.until) { delete store.muted[id]; save(); return false; }   // the timer ran out
  return true;
};
/** What a muted player is told: how long is left (or that it stays off until the owner turns it back on). */
export function mutedMessage(id: string | undefined | null) {
  const m = id ? store.muted[id] : undefined;
  if (!m?.until) return MUTED_MESSAGE;
  const mins = Math.max(1, Math.ceil((m.until - Date.now()) / 60_000));
  const left = mins >= 120 ? `${Math.round(mins / 60)} hours` : mins >= 60 ? 'about an hour' : `${mins} minute${mins === 1 ? '' : 's'}`;
  return `Your chat is turned off for ${left} for breaking the game rules. You can still play, and it turns back on by itself.`;
}
export function mute(id: string, name: string, reason: string, auto = false, ms?: number) {
  store.muted[id] = { name, reason: String(reason || '').slice(0, 200), at: Date.now(), ...(auto ? { auto: true } : {}), ...(ms ? { until: Date.now() + ms } : {}) };
  save();
}
export function unmute(id: string) { delete store.muted[id]; if (store.muteLevel) delete store.muteLevel[id]; strikes.delete(id); save(); }
export const listMuted = () => Object.entries(store.muted).filter(([id]) => isMuted(id)).map(([id, m]) => ({ id, ...m })).sort((a, b) => b.at - a.at);

/** The strike count a player is at right now, 0 to 2 (used for the warning text). */
export const strikeCount = (id: string) => (strikes.get(id) ?? []).filter((t) => Date.now() - t < 600_000).length;

/** Foul language is starred out and the player is warned each time. The third offence within 10 minutes turns the chat off for a while: 10 minutes the first time, an hour the next, then a day.
 *  A day-long mute also sends the owner a report, so a person can decide about a longer suspension. Returns how long the mute is (ms), or 0 when this was only a warning. */
const strikes = new Map<string, number[]>();
export function strike(id: string, name: string, said: string, why = 'foul language'): number {
  const now = Date.now();
  const list = [...(strikes.get(id) ?? []).filter((t) => now - t < 600_000), now];
  strikes.set(id, list);
  if (list.length < 3) return 0;
  strikes.delete(id);
  store.muteLevel ??= {};
  const prev = store.muteLevel[id];
  const level = prev && now - prev.at < LEVEL_MEMORY_MS ? prev.n : 0;   // how many timed mutes in the last 30 days
  const ms = MUTE_STEPS_MS[Math.min(level, MUTE_STEPS_MS.length - 1)];
  store.muteLevel[id] = { n: level + 1, at: now };
  mute(id, name, `Automatic: repeated ${why} (mute ${level + 1})`, true, ms);
  if (level + 1 >= MUTE_STEPS_MS.length && !store.reports.some((x) => x.byId === 'system' && x.targetId === id && now - x.at < 3600_000)) {
    store.reports.unshift({ n: store.nextReport++, at: now, byId: 'system', byName: 'Automatic filter', targetId: id, targetName: name, reason: why === 'foul language' ? 'Foul language' : 'Spam', note: `Chat turned off ${level + 1} times in 30 days (now for a day). Last message: ${String(said).slice(0, 120)}`.slice(0, 300) });
    store.reports = store.reports.slice(0, 500);
  }
  save();
  return ms;
}

// ---- devices: a suspended player can't just make a new account from the same browser ----
/** Remembers which browser (a random cookie the server hands out) an account was used from. */
export function noteDevice(id: string, dev: string) {
  if (!id || !dev || store.devices[id] === dev) return;
  store.devices[id] = dev;
  if (store.bans[id]) store.bannedDevices[dev] = true;
  save();
}
/** Groups of accounts that were used from the same browser (ids only; the browser's own code is never shown). */
export function sharedDeviceGroups(): string[][] {
  const by = new Map<string, string[]>();
  for (const [id, dev] of Object.entries(store.devices)) by.set(dev, [...(by.get(dev) ?? []), id]);
  return [...by.values()].filter((g) => g.length > 1);
}
/** Were these two different accounts used from the same browser? (Used to keep one person's several accounts off the same table.) */
export const sameDevice = (a: string, b: string) => !!a && !!b && a !== b && !!store.devices[a] && store.devices[a] === store.devices[b];
export const isDeviceBanned = (dev: string) => !!dev && !!store.bannedDevices[dev];

/** Account deletion: drop the chat mute and the device link. The suspension itself (name, email, reason) is kept so it cannot be dodged by deleting. */
export function forget(id: string) {
  delete store.muted[id];
  if (store.ips) delete store.ips[id];
  if (!store.bans[id]) delete store.devices[id];
  save();
}

// ---- internet addresses (owner's eyes only): which accounts connect from the same address ----
// Used for nothing automatic. Several people in one home share an address and may play together, so this never separates or blocks anyone.
// An address is kept 30 days after its last use, at most 4 per account, and is shown only in the owner page.
const IP_KEEP_MS = 30 * 24 * 3600_000;
const IP_PER_ACCOUNT = 4;
export function noteIp(id: string, ip: string) {
  ip = String(ip || '').slice(0, 64);
  if (!id || !ip || ip === 'undefined') return;
  const now = Date.now();
  store.ips ??= {};
  const list = (store.ips[id] ?? []).filter((x) => now - x.at < IP_KEEP_MS);
  const mine = list.find((x) => x.ip === ip);
  if (mine) { if (now - mine.at < 3600_000) { store.ips[id] = list; return; } mine.at = now; }   // saved at most once an hour per address
  else list.push({ ip, at: now });
  store.ips[id] = list.sort((a, b) => b.at - a.at).slice(0, IP_PER_ACCOUNT);
  save();
}
/** The country an address belongs to (approximate, looked up on this server; nothing is sent anywhere). */
export function placeOf(ip: string): string {
  try { const r = geoip.lookup(String(ip).replace(/^::ffff:/, '')); return r?.name || r?.country || ''; } catch { return ''; }
}

const placeCache = new Map<string, string>();
/** Looks up the IPv6 addresses in one pass so placeDetail() can answer straight away. */
export async function warmPlaces(ips: string[]) {
  const v6 = ips.map((x) => String(x).replace(/^::ffff:/, '')).filter((x) => x.includes(':') && !placeCache.has(x));
  if (v6.length) await lookupV6(v6);
}
/** Country, plus state and city when the address is a normal IPv4 one (approximate; looked up on this server, nothing is sent anywhere). */
export async function placeDetail(ip: string): Promise<string> {
  const clean = String(ip).replace(/^::ffff:/, '');
  const hit = placeCache.get(clean); if (hit !== undefined) return hit;
  if (/^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(clean)) return '';   // private / local addresses have no place
  const country = placeOf(clean);
  let out = country;
  try {
    if (clean.includes(':')) {   // IPv6: city and state come from the table read by warmPlaces() before the list is built
      const c = cachedV6(clean); if (c) out = [c, country].filter(Boolean).join(', ');
    } else if (/^\d+\.\d+\.\d+\.\d+$/.test(clean)) {
      const r = await fastGeo.lookup(clean);
      if (r) out = [r.city, r.region, country || r.country].filter(Boolean).join(', ');
    }
  } catch { /* keep the country */ }
  // an IPv6 answer without its city (table not ready yet) is not remembered, so the next look can fill it in
  if (!clean.includes(':') || cachedV6(clean)) { if (placeCache.size > 5000) placeCache.clear(); placeCache.set(clean, out); }
  return out;
}

/** Every account's recent addresses (owner-only view), newest player first. */
export function allIps() {
  const now = Date.now(), out: { id: string; list: { ip: string; at: number }[] }[] = [];
  for (const [id, list] of Object.entries(store.ips ?? {})) { const l = list.filter((x) => now - x.at < IP_KEEP_MS).sort((a, b) => b.at - a.at); if (l.length) out.push({ id, list: l }); }
  return out.sort((a, b) => b.list[0].at - a.list[0].at);
}

/** Addresses used by two or more accounts in the last 30 days, with who and when. */
export function sharedIpGroups() {
  const now = Date.now(), by = new Map<string, { id: string; at: number }[]>();
  for (const [id, list] of Object.entries(store.ips ?? {})) for (const x of list) if (now - x.at < IP_KEEP_MS) by.set(x.ip, [...(by.get(x.ip) ?? []), { id, at: x.at }]);
  return [...by.entries()].filter(([, v]) => v.length > 1).map(([ip, accounts]) => ({ ip, accounts: accounts.sort((a, b) => b.at - a.at) })).sort((a, b) => b.accounts[0].at - a.accounts[0].at);
}

/** Two different accounts that look like one device (same address, same screen/device traits) are at the same public table: leave the owner a note. Never blocks anyone. */
export function flagLookalike(aId: string, aName: string, bId: string, bName: string) {
  const now = Date.now();
  if (store.reports.some((x) => x.byId === 'system' && x.reason === 'Same device?' && now - x.at < 6 * 3600_000 && x.note.includes(`[${aId}]`) && x.note.includes(`[${bId}]`))) return;
  store.reports.unshift({ n: store.nextReport++, at: now, byId: 'system', byName: 'Automatic check', targetId: bId, targetName: bName, reason: 'Same device?', note: `${aName} [${aId}] and ${bName} [${bId}] sat at the same public table and look like the same device (same address and device traits). Families with similar devices can match too, so just have a look.` });
  store.reports = store.reports.slice(0, 500);
  save();
}
