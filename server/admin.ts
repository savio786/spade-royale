// Owner-only tools: the list of players who signed up, suspending cheaters, wiping their winnings and reading player reports.
// Locked behind the ADMIN_KEY secret set in Render (never in the code). Without ADMIN_KEY (16+ characters) it is all switched off
// and every address here answers "not found".
import { createHash, timingSafeEqual } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import { exportAll, listRecords } from './storage';
import { setWalletOn, topBalances, walletOn } from './wallet';
import type { Account } from './accounts';
import { playerModeration, warmPlaces, placeDetail, allIps, sharedIpGroups, ban, dismissReport, isBanned, isMuted, listBans, listMuted, listReports, mute, unban, unmute } from './moderation';
import { removePlayer } from './leaderboard';
import { analyticsReport } from './analytics';
import { giftCoins, MAX_GIFT } from './referrals';
import { reviewReport } from './review';
import { searchChatLog } from './chatlog';
import { recipients, sendAll, sendTest, status as mailStatus, mailConfigured } from './announce';
import { raiseStats } from './history';
import { chatAccessList, chatOpenWindow, grantChatDays, setChatOpen } from './payments';

const KEY = (process.env.ADMIN_KEY || '').trim();
export const adminEnabled = KEY.length >= 16;
const digest = (s: string) => createHash('sha256').update(s).digest();

// too many wrong keys from one address: locked out for 15 minutes
const fails = new Map<string, { n: number; until: number }>();
const MAX_FAILS = 5, LOCK_MS = 15 * 60_000;

const send = (res: ServerResponse, code: number, type: string, body: string, extra: Record<string, string> = {}) => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-robots-tag': 'noindex', ...extra });
  res.end(body);
};
const json = (res: ServerResponse, code: number, body: unknown) => send(res, code, 'application/json', JSON.stringify(body));
// a spreadsheet would run a cell that starts with = + - @ as a formula: neutralise those
const cell = (v: unknown) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
const body = (req: IncomingMessage) => new Promise<Record<string, unknown>>((resolve) => {
  let raw = ''; req.on('data', (d) => { raw += d; if (raw.length > 4000) req.destroy(); });
  req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); } });
  req.on('error', () => resolve({}));
});
const acctId = (id: unknown) => String(id ?? '').slice(0, 64);

export async function adminApi(req: IncomingMessage, res: ServerResponse, url: URL, ip: string, onBan: (id: string) => void, onWallet: () => void = () => {}, onClearChat: () => void = () => {}) {
  if (!adminEnabled) return json(res, 404, { error: 'not found' });
  const p = url.pathname;
  const known = (req.method === 'GET' && ['/api/admin/users', '/api/admin/find', '/api/admin/bans', '/api/admin/reports', '/api/admin/muted', '/api/admin/ips', '/api/admin/allips', '/api/admin/player', '/api/admin/backup', '/api/admin/analytics', '/api/admin/wallet', '/api/admin/announce', '/api/admin/review', '/api/admin/chat', '/api/admin/chatlog'].includes(p))
    || (req.method === 'POST' && ['/api/admin/ban', '/api/admin/unban', '/api/admin/wipe', '/api/admin/mute', '/api/admin/unmute', '/api/admin/gift', '/api/admin/chatday', '/api/admin/chatopen', '/api/admin/clearchat', '/api/admin/announce', '/api/admin/reports/dismiss', '/api/admin/wallet'].includes(p));
  if (!known) return json(res, 404, { error: 'not found' });
  const f = fails.get(ip);
  if (f && f.until > Date.now()) return json(res, 429, { error: 'Too many wrong keys. Try again in 15 minutes.' });
  const given = String(req.headers['x-admin-key'] || '');
  if (!given || !timingSafeEqual(digest(given), digest(KEY))) {
    const n = (f && f.until > 0 && f.until <= Date.now() ? 0 : f?.n ?? 0) + 1;
    fails.set(ip, { n, until: n >= MAX_FAILS ? Date.now() + LOCK_MS : 0 });
    return json(res, 403, { error: 'Wrong key.' });
  }
  fails.delete(ip);

  if (p === '/api/admin/backup') {   // everything the game stores, as one file (it contains password hashes and account keys: keep it private)
    const all = await exportAll(url.searchParams.get('photos') === '1');
    const day = new Date().toISOString().slice(0, 10);
    return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ app: 'spade-haven', exportedAt: new Date().toISOString(), records: all }), { 'content-disposition': `attachment; filename="spade-haven-backup-${day}.json"` });
  }

  if (p === '/api/admin/analytics') return json(res, 200, await analyticsReport());

  const accounts = await listRecords<Account>('acct-');
  const row = (a: Account) => ({ id: a.id, name: a.name, kind: a.kind ?? 'guest', email: a.email ?? '', joined: a.createdAt || 0, lastSaved: a.updatedAt || 0, banned: isBanned(a.id), muted: isMuted(a.id) });

  if (p === '/api/admin/users') {
    const rows = accounts.map(row).sort((x, y) => y.joined - x.joined);
    const withEmail = rows.filter((r) => r.email);
    if (url.searchParams.get('format') === 'csv') {
      const list = url.searchParams.get('all') === '1' ? rows : withEmail;
      const iso = (t: number) => (t ? new Date(t).toISOString() : '');
      const text = ['name,sign-in type,email,joined,last saved', ...list.map((r) => [r.name, r.kind, r.email, iso(r.joined), iso(r.lastSaved)].map(cell).join(','))].join('\r\n');
      return send(res, 200, 'text/csv; charset=utf-8', text, { 'content-disposition': 'attachment; filename="spade-haven-players.csv"' });
    }
    const byKind: Record<string, number> = {};
    for (const r of rows) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
    return json(res, 200, { total: rows.length, withEmail: withEmail.length, byKind, rows: url.searchParams.get('all') === '1' ? rows : withEmail });
  }
  if (p === '/api/admin/find') {   // any player, guests included, by name or email
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    if (q.length < 2) return json(res, 200, { rows: [] });
    // by name, by email, or by the start of the player's ID (what the server log shows, e.g. "wallet: refused daily 2000 for gmvoqo4u")
    return json(res, 200, { rows: accounts.filter((a) => a.name.toLowerCase().includes(q) || (a.email ?? '').toLowerCase().includes(q) || (q.length >= 6 && a.id.toLowerCase().startsWith(q))).slice(0, 30).map(row) });
  }
  if (p === '/api/admin/wallet' && req.method === 'GET') {   // the server-side coins switch, and the biggest balances saved in accounts (what wallets will start from)
    const saved = accounts.map((a) => ({ id: a.id, name: a.name, kind: a.kind ?? 'guest', coins: Math.max(0, Math.floor(Number((a.profile as Record<string, unknown> | undefined)?.coins) || 0)) })).sort((x, y) => y.coins - x.coins);
    const live = await topBalances(15);
    const names = new Map(accounts.map((a) => [a.id, a.name]));
    return json(res, 200, { on: walletOn(), saved: { players: saved.length, total: saved.reduce((t, x) => t + x.coins, 0), top: saved.slice(0, 25) }, live: { ...live, top: live.top.map((w) => ({ ...w, name: names.get(w.id) ?? w.id.slice(0, 8) })) } });
  }
  if (p === '/api/admin/chat') {   // who has chat on right now (Chat Pass, free invite days or VIP), longest-lasting first
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const far = (u: number) => (u === -1 ? Infinity : u);
    const rows = chatAccessList().map((c) => { const a = byId.get(c.id); return { ...c, name: a?.name ?? '(account not found)', kind: a?.kind ?? '', email: a?.email ?? '' }; })
      .sort((x, y) => far(Math.max(y.passUntil, y.vipUntil)) - far(Math.max(x.passUntil, x.vipUntil)));
    return json(res, 200, { rows, open: chatOpenWindow() });
  }
  if (p === '/api/admin/review') return json(res, 200, reviewReport(accounts));
  if (p === '/api/admin/player') {   // one player's whole picture: account, games, addresses with places, reports, mute/suspension, latest chat
    const id = String(url.searchParams.get('id') || '').trim();
    const a = accounts.find((x) => x.id === id);
    if (!a) return json(res, 404, { error: 'Player not found.' });
    const m = playerModeration(id);
    await warmPlaces(m.ips.map((x) => x.ip));
    const ips = await Promise.all(m.ips.map(async (x) => ({ ...x, place: await placeDetail(x.ip) })));
    const st = ((await raiseStats(a.profile as Record<string, unknown> | null, id) as Record<string, unknown> | null)?.stats ?? {}) as Record<string, number>;
    const chat = searchChatLog({ player: id, limit: 30 }).rows;
    return json(res, 200, { id, name: a.name, kind: a.kind ?? 'guest', email: a.email ?? '', joined: a.createdAt || 0, lastSaved: a.updatedAt || 0, played: Number(st.played) || 0, won: Number(st.won) || 0, ban: m.ban, mute: m.mute, reportsAgainst: m.reportsAgainst, reportsMade: m.reportsMade, ips, chat });
  }
  if (p === '/api/admin/allips') {   // owner-only: each player's recent addresses
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const list = allIps().slice(0, 300);
    await warmPlaces(list.flatMap((r) => r.list.slice(0, 5).map((x) => x.ip)));
    const rows = await Promise.all(list.map(async (r) => ({ id: r.id, name: byId.get(r.id)?.name ?? '(deleted)', banned: isBanned(r.id), ips: await Promise.all(r.list.slice(0, 5).map(async (x) => ({ ...x, place: await placeDetail(x.ip) }))) })));
    return json(res, 200, { rows });
  }
  if (p === '/api/admin/ips') {   // accounts that connect from the same internet address (a household is normal; this only lists, it never acts)
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const shared = sharedIpGroups().slice(0, 100);
    await warmPlaces(shared.map((g) => g.ip));
    const groups = await Promise.all(shared.map(async (g) => ({ ip: g.ip, place: await placeDetail(g.ip), accounts: g.accounts.map((x) => ({ id: x.id, name: byId.get(x.id)?.name ?? '(deleted)', last: x.at, banned: isBanned(x.id), muted: isMuted(x.id) })) })));
    return json(res, 200, { rows: groups });
  }
  if (p === '/api/admin/announce' && req.method === 'GET') return json(res, 200, { recipients: (await recipients(accounts)).length, mailReady: mailConfigured(), status: mailStatus });
  if (p === '/api/admin/chatlog') return json(res, 200, searchChatLog({ player: url.searchParams.get('player') ?? '', word: url.searchParams.get('word') ?? '', where: url.searchParams.get('where') ?? '' }));
  if (p === '/api/admin/muted') return json(res, 200, { rows: listMuted() });
  if (p === '/api/admin/bans') return json(res, 200, { rows: listBans() });
  if (p === '/api/admin/reports') return json(res, 200, { rows: listReports().map((r) => ({ ...r, targetBanned: isBanned(r.targetId), targetMuted: isMuted(r.targetId) })) });

  const b = await body(req);
  if (p === '/api/admin/reports/dismiss') { dismissReport(Number(b.n)); return json(res, 200, { ok: true }); }
  if (p === '/api/admin/wallet') { await setWalletOn(b.on === true); onWallet(); console.log(`[admin] server-side coins ${b.on === true ? 'ON' : 'OFF'}`); return json(res, 200, { ok: true, on: walletOn() }); }
  if (p === '/api/admin/announce') {   // test (to one address you type) or send to everyone who can be emailed, one separate email each
    const subject = String(b.subject ?? '').trim().slice(0, 120), text = String(b.body ?? '').trim();
    if (!subject || text.length < 10) return json(res, 400, { error: 'Write a subject and a message first.' });
    if (!mailConfigured()) return json(res, 400, { error: 'Email is not set up on the server.' });
    if (typeof b.testTo === 'string' && b.testTo) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.testTo)) return json(res, 400, { error: 'That test address does not look right.' });
      const ok = await sendTest(b.testTo, subject, text);
      return json(res, ok ? 200 : 502, ok ? { ok: true } : { error: 'The mail service refused it. Check the server log.' });
    }
    const list = await recipients(accounts);
    if (b.confirmCount !== list.length) return json(res, 400, { error: `The count changed (now ${list.length}). Reload and check again.` });
    if (!(await sendAll(list, subject, text))) return json(res, 409, { error: 'An announcement is already being sent.' });
    console.log(`[admin] announcement "${subject}" started for ${list.length} players`);
    return json(res, 200, { ok: true, total: list.length });
  }
  if (p === '/api/admin/clearchat') { onClearChat(); console.log('[admin] lobby chat cleared'); return json(res, 200, { ok: true }); }
  if (p === '/api/admin/chatopen') {   // everyone may type from one time to another (at most 7 days); until 0 closes it
    const from = Number(b.from), until = Number(b.until);
    if (until === 0) { setChatOpen(0, 0); console.log('[admin] typing chat for everyone: closed'); return json(res, 200, { ok: true }); }
    if (!Number.isFinite(from) || !Number.isFinite(until) || until <= Date.now() || until <= from || until - from > 7 * 864e5) return json(res, 400, { error: 'Pick a start and an end in the future, at most 7 days apart.' });
    setChatOpen(from, until);
    console.log(`[admin] typing chat open to everyone from ${new Date(from).toISOString()} to ${new Date(until).toISOString()}`);
    return json(res, 200, { ok: true });
  }
  const id = acctId(b.id);
  const a = accounts.find((x) => x.id === id);
  if (!a) return json(res, 404, { error: 'That account was not found.' });
  if (p === '/api/admin/ban') { ban(a.id, a.name, String(b.reason || ''), a.email); onBan(a.id); return json(res, 200, { ok: true }); }
  if (p === '/api/admin/unban') { unban(a.id); return json(res, 200, { ok: true }); }
  if (p === '/api/admin/mute') { mute(a.id, a.name, String(b.reason || '')); return json(res, 200, { ok: true }); }
  if (p === '/api/admin/unmute') { unmute(a.id); return json(res, 200, { ok: true }); }
  if (p === '/api/admin/gift') {   // owner gift (e.g. making up a loss): whole coins, capped, written to the server log
    const coins = Math.floor(Number(b.coins));
    if (!Number.isFinite(coins) || coins < 1 || coins > MAX_GIFT) return json(res, 400, { error: `Enter between 1 and ${MAX_GIFT.toLocaleString('en-US')} coins.` });
    giftCoins(a.id, coins);
    console.log(`[admin] gift ${coins} coins to ${a.id} (${a.name})`);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/chatday') {   // owner gives free Chat Pass days (1 to 30), added to what the player has
    const days = Math.floor(Number(b.days));
    if (!Number.isFinite(days) || days < 1 || days > 30) return json(res, 400, { error: 'Enter between 1 and 30 days.' });
    grantChatDays(a.id, days);
    console.log(`[admin] ${days} free chat day(s) to ${a.id} (${a.name})`);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/wipe') { removePlayer(a.id, a.name); return json(res, 200, { ok: true }); }
  return json(res, 404, { error: 'not found' });
}
