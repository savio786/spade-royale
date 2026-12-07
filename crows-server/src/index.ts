// Crows Haven game server (Cloudflare Worker + Durable Objects). Spades doesn't use any of this.
//
//  Board         the weekly leaderboard + Crows' Fame (like Spade Haven's): GET /board?pid=, POST /result
//  Push          notifications (gift ready, free spin, weekly result, someone joined your table): GET /push/key,
//                POST /push/subscribe, /push/schedule, /push/unsubscribe. Its signing key is made and kept inside it.
//  Worker        HTTP: POST /quick, POST /create, POST /private, GET /code/:CODE, GET /tables, GET /lobby, GET /health · WebSocket: /ws/:tableId
//  Lobby (one)   finds an open public table for "Play online", makes private tables with invite codes
//  Table (each)  one table: seats, the game (shared/crows/engine), computer players (shared/crows/bot),
//                countdowns, turn timers, reconnects and the fixed chat
//
// On a public table each empty seat gets a 5-second countdown, then a computer player sits down
// (a person joining starts a fresh countdown); anyone seated can press "Start now". Private tables wait for the host.
import { DurableObject } from 'cloudflare:workers';
import {
  applyAction, createGame, startRound, viewFor, RuleError, sideOf, DEFAULT_TARGET,
  type CrowsAction, type CrowsState, type Seat,
} from '../../shared/crows/engine';
import { botAction } from '../../shared/crows/bot';
import { isCrowsChat, BOT_REPLY, BOT_GREET, BOT_MADE, BOT_SET } from '../../shared/crows/chat';
import type { ClientMsg, ServerMsg, TableInfo } from '../../shared/crows/protocol';
import { validateName, squash, isGuestName } from '../../shared/crows/names';
import { CROWS_PORTRAITS } from '../../src/crows/portraits';
import { BOT_PHOTOS } from '../../shared/botphotos';
import { normBet, crowsCity, prizeOf } from '../../shared/crows/bets';
import { buildPush, b64url, fromB64url } from './webpush';

export interface Env {
  LOBBY: DurableObjectNamespace<Lobby>;
  TABLE: DurableObjectNamespace<Table>;
  NAMES: DurableObjectNamespace<Names>;
  BOARD: DurableObjectNamespace<Board>;
  PUSH: DurableObjectNamespace<Push>;
  /** testing only: shorter countdowns, e.g. "0.1" */
  TIME_SCALE?: string;
}

const TARGETS = [300, 400, 500];
const normTarget = (t: unknown) => (TARGETS.includes(Number(t)) ? Number(t) : DEFAULT_TARGET);
const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS } });

// ---------------------------------------------------------------- Worker
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const lobby = () => env.LOBBY.get(env.LOBBY.idFromName('lobby'));
    const board = () => env.BOARD.get(env.BOARD.idFromName('board'));
    const push = () => env.PUSH.get(env.PUSH.idFromName('push'));
    try {
      if (url.pathname === '/health') return json({ ok: true, game: 'crows-haven' });
      if (url.pathname === '/name' && req.method === 'POST') {
        const b = await req.json().catch(() => ({})) as { pid?: string; secret?: string; name?: string; check?: boolean };
        const r = await env.NAMES.get(env.NAMES.idFromName('names')).claim(String(b.pid ?? ''), String(b.secret ?? ''), b.name, !!b.check);
        if (r.ok && !b.check) await board().touch(String(b.pid), r.name, null);
        return json(r);
      }
      if (url.pathname === '/board') return json(await board().board(url.searchParams.get('pid') ?? ''));
      if (url.pathname === '/push/key') return json({ publicKey: await push().publicKey() });
      if (url.pathname.startsWith('/push/') && req.method === 'POST') {
        const b = await req.json().catch(() => ({})) as PushReq;
        const pid = String(b.pid ?? '');
        if (!(await env.NAMES.get(env.NAMES.idFromName('names')).verify(pid, String(b.secret ?? '')))) return json({ ok: false, message: 'Unknown player' }, 403);
        if (url.pathname === '/push/subscribe') return json(await push().subscribe(pid, b));
        if (url.pathname === '/push/schedule') return json(await push().schedule(pid, b));
        if (url.pathname === '/push/unsubscribe') return json(await push().unsubscribe(pid));
      }
      if (url.pathname === '/result' && req.method === 'POST') {
        const b = await req.json().catch(() => ({})) as { pid?: string; secret?: string; gameId?: string; won?: boolean; bet?: number; avatar?: string };
        const pid = String(b.pid ?? ''), name = await env.NAMES.get(env.NAMES.idFromName('names')).verify(pid, String(b.secret ?? ''));
        if (!name) return json({ ok: false, message: 'Unknown player' }, 403);
        return json(await board().result(pid, name, String(b.avatar ?? ''), String(b.gameId ?? ''), !!b.won, normBet(b.bet)));
      }
      if (url.pathname === '/quick' && req.method === 'POST') {
        const b = await req.json().catch(() => ({})) as { target?: number; bet?: number };
        return json({ tableId: await lobby().quick(normTarget(b.target), normBet(b.bet)) });
      }
      if (url.pathname === '/private' && req.method === 'POST') {
        const b = await req.json().catch(() => ({})) as { target?: number; bet?: number };
        if (!(await lobby().allowNew(clientIp(req)))) return json({ message: 'You’ve made a lot of tables — please wait a few minutes.' }, 429);
        return json(await lobby().createPrivate(normTarget(b.target), normBet(b.bet)));
      }
      if (url.pathname === '/lobby') return json(await lobby().counts());
      if (url.pathname === '/diag' && req.method === 'POST') {
        const text = (await req.text()).slice(0, 12000);
        if (!(await lobby().allowNew('diag:' + clientIp(req)))) return json({ ok: false }, 429);
        return json(await lobby().addDiag(text));
      }
      if (url.pathname === '/diag') return json(await lobby().diag());
      if (url.pathname === '/tables') return json(await lobby().list());
      if (url.pathname === '/create' && req.method === 'POST') {
        const b = await req.json().catch(() => ({})) as { target?: number; bet?: number };
        if (!(await lobby().allowNew(clientIp(req)))) return json({ message: 'You’ve made a lot of tables — please wait a few minutes.' }, 429);
        return json({ tableId: await lobby().create(normTarget(b.target), normBet(b.bet)) });
      }
      const code = url.pathname.match(/^\/code\/([A-Za-z]{5})$/)?.[1];
      if (code) {
        const tableId = await lobby().byCode(code.toUpperCase());
        return tableId ? json({ tableId }) : json({ error: 'No table with that code' }, 404);
      }
      const ws = url.pathname.match(/^\/ws\/([\w-]{8,64})$/)?.[1];
      if (ws) {
        if (req.headers.get('upgrade') !== 'websocket') return json({ error: 'expected a websocket' }, 426);
        return env.TABLE.get(env.TABLE.idFromName(ws)).fetch(req);
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: (e as Error).message }, 500);
    }
  },
};

// ---------------------------------------------------------------- Lobby
interface SeatInfo { name: string; avatar: string; bot: boolean }
interface Entry { id: string; target: number; bet?: number; isPrivate: boolean; code: string | null; seated: number; humans?: number; started: boolean; pending: number[]; updatedAt: number;
  /** made with "Create table" in the online lobby */ created?: boolean; seats?: (SeatInfo | null)[]; over?: boolean }
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

/** The caller's internet address (Cloudflare adds it), used only to limit how fast tables can be made. */
const clientIp = (req: Request) => req.headers.get('cf-connecting-ip') ?? 'local';
const NEW_TABLES_PER_WINDOW = 6, NEW_TABLE_WINDOW_MS = 5 * 60e3;

export class Lobby extends DurableObject<Env> {
  private tables: Record<string, Entry> = {};
  /** recent "Create table" / private tables per internet address (kept in memory only) */
  private made = new Map<string, number[]>();
  /** At most 6 new tables in 5 minutes from one internet address, so nobody can flood the server with tables. */
  async allowNew(ip: string): Promise<boolean> {
    const now = Date.now();
    const recent = (this.made.get(ip) ?? []).filter((t) => now - t < NEW_TABLE_WINDOW_MS);
    if (recent.length >= NEW_TABLES_PER_WINDOW) { this.made.set(ip, recent); return false; }
    recent.push(now); this.made.set(ip, recent);
    if (this.made.size > 5000) this.made.clear();
    return true;
  }
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.tables = (await ctx.storage.get<Record<string, Entry>>('tables')) ?? {}; });
  }
  private async save() { await this.ctx.storage.put('tables', this.tables); }
  private prune(now = Date.now()) {
    for (const [id, e] of Object.entries(this.tables)) {
      e.pending = e.pending.filter((t) => now - t < 20_000);         // someone sent to a table who never arrived
      if (now - e.updatedAt > 6 * 3600e3) delete this.tables[id];
    }
  }
  private async open(target: number, bet: number, isPrivate: boolean, code: string | null, created = false) {
    const id = crypto.randomUUID();
    await this.env.TABLE.get(this.env.TABLE.idFromName(id)).init(id, target, isPrivate, code, bet, created);
    const e: Entry = { id, target, bet, isPrivate, code, seated: 0, humans: 0, started: false, pending: [], updatedAt: Date.now(), created };
    this.tables[id] = e;
    return e;
  }
  /** "Play online": a public table with the same game points and bet that's still filling up, or a new one. */
  async quick(target: number, bet = 0): Promise<string> {
    const now = Date.now();
    this.prune(now);
    let e = Object.values(this.tables)
      .filter((x) => !x.isPrivate && !x.started && x.target === target && (x.bet ?? 0) === bet && x.seated + x.pending.length < 4 && now - x.updatedAt < 10 * 60e3)
      .sort((a, b) => b.seated - a.seated)[0];
    if (!e) e = await this.open(target, bet, false, null);
    e.pending.push(now);
    await this.save();
    return e.id;
  }
  /** "Create table" in the online lobby: a new public table with the player's bet and game points; it shows in the lobby for others to join. */
  async create(target: number, bet = 0): Promise<string> {
    this.prune();
    const e = await this.open(target, bet, false, null, true);
    e.pending.push(Date.now());
    await this.save();
    return e.id;
  }
  /** The online lobby's list: public tables someone is sitting at — open ones first, then games being played. */
  async list(): Promise<{ id: string; target: number; bet: number; started: boolean; seats: (SeatInfo | null)[] }[]> {
    const now = Date.now();
    this.prune(now);
    return Object.values(this.tables)
      .filter((e) => !e.isPrivate && !e.over && (e.humans ?? 0) > 0 && now - e.updatedAt < 30 * 60e3)
      .map((e) => ({ id: e.id, target: e.target, bet: e.bet ?? 0, started: e.started, seats: e.seats ?? [null, null, null, null] }))
      .sort((a, b) => Number(a.started) - Number(b.started) || a.bet - b.bet)
      .slice(0, 60);
  }
  async createPrivate(target: number, bet = 0): Promise<{ tableId: string; code: string }> {
    this.prune();
    const used = new Set(Object.values(this.tables).map((x) => x.code));
    let code = '';
    do code = Array.from({ length: 5 }, () => pick([...CODE_LETTERS])).join(''); while (used.has(code));
    const e = await this.open(target, bet, true, code);
    await this.save();
    return { tableId: e.id, code };
  }
  async byCode(code: string): Promise<string | null> {
    return Object.values(this.tables).find((x) => x.code === code)?.id ?? null;
  }
  /** Crash reports from players' devices (no names or ids: screen, phase, counts, device) — the newest 200. */
  async addDiag(text: string) {
    let r: unknown;
    try { r = JSON.parse(text); } catch { return { ok: false }; }
    const list = (await this.ctx.storage.get<unknown[]>('diag')) ?? [];
    list.unshift({ got: new Date().toISOString(), ...(r as object) });
    await this.ctx.storage.put('diag', list.slice(0, 200));
    return { ok: true };
  }
  async diag() { return (await this.ctx.storage.get<unknown[]>('diag')) ?? []; }

  /** The online lobby: people waiting at public tables (by game points and bet) and how many games are being played. */
  async counts(): Promise<{ waiting: Record<string, number>; playing: number }> {
    const now = Date.now();
    this.prune(now);
    const waiting: Record<string, number> = {};
    let playing = 0;
    for (const e of Object.values(this.tables)) {
      if (now - e.updatedAt > 10 * 60e3) continue;
      if (e.started) { playing++; continue; }
      if (e.isPrivate || !e.humans) continue;
      const k = `${e.target}:${e.bet ?? 0}`;
      waiting[k] = (waiting[k] ?? 0) + e.humans;
    }
    return { waiting, playing };
  }
  /** a table reports how many seats are taken (and by how many people) and whether the game has started */
  async update(id: string, seated: number, started: boolean, joined: boolean, humans = 0, seats?: (SeatInfo | null)[], over = false) {
    const e = this.tables[id];
    if (!e) return;
    e.seated = seated; e.humans = humans; e.started = started; e.updatedAt = Date.now();
    if (seats) e.seats = seats;
    e.over = over;
    if (joined) e.pending.shift();
    await this.save();
  }
  async remove(id: string) { delete this.tables[id]; await this.save(); }
}

// ---------------------------------------------------------------- Names
// One place that knows every player's name, so no two people have the same one.
//   n:<squashed name> → player id        p:<player id> → { name, secret }
// A name belongs to the device that claimed it (its secret). Changing name frees the old one.
interface NameOwner { name: string; secret: string }
export type ClaimResult = { ok: true; name: string } | { ok: false; message: string; taken?: boolean };
const PID_RE = /^[\w-]{6,64}$/;

export class Names extends DurableObject<Env> {
  /** The registered name of the player this device secret belongs to, or null. */
  async verify(pid: string, secret: string): Promise<string | null> {
    if (!PID_RE.test(pid)) return null;
    const me = await this.ctx.storage.get<NameOwner>(`p:${pid}`);
    return me && me.secret === secret ? me.name : null;
  }
  async claim(pid: string, secret: string, raw: unknown, check: boolean): Promise<ClaimResult> {
    if (!PID_RE.test(pid) || secret.length < 16 || secret.length > 128) return { ok: false, message: 'Something went wrong — please reload and try again.' };
    const v = validateName(raw, true);
    if (!v.ok) return v;
    const st = this.ctx.storage;
    const me = await st.get<NameOwner>(`p:${pid}`);
    if (me && me.secret !== secret) return { ok: false, message: 'This player belongs to another device.' };
    // the game re-sends its automatic guest name when it opens: never let that replace a name the player chose
    if (me && isGuestName(v.name) && !isGuestName(me.name)) return { ok: true, name: me.name };
    const key = `n:${squash(v.name)}`;
    const owner = await st.get<string>(key);
    if (owner && owner !== pid) return { ok: false, taken: true, message: `“${v.name}” is taken — please pick another name.` };
    if (check) return { ok: true, name: v.name };
    if (me && squash(me.name) !== squash(v.name)) await st.delete(`n:${squash(me.name)}`);   // the old name is free again
    await st.put({ [key]: pid, [`p:${pid}`]: { name: v.name, secret } satisfies NameOwner });
    return { ok: true, name: v.name };
  }
  /** The name a player may use at a table: their registered name, or their automatic guest name. */
  async nameFor(pid: string, wanted: string): Promise<string | null> {
    const me = PID_RE.test(pid) ? await this.ctx.storage.get<NameOwner>(`p:${pid}`) : undefined;
    if (me) return me.name;
    if (isGuestName(wanted)) {
      const owner = await this.ctx.storage.get<string>(`n:${squash(wanted)}`);
      if (!owner || owner === pid) return wanted;
    }
    return null;
  }
}

// ---------------------------------------------------------------- Board
// The weekly leaderboard, like Spade Haven's: coins won this week (each win adds the prize, each loss takes off the bet,
// never below 0), last week's top 100 (rank rewards are claimed in the game), the weekly champions and all-time totals
// (Crows' Fame). Weeks start Sunday 00:00 UTC. Only games played for coins count; only real players are listed.
interface LbRow { name: string; avatar: string; earnings: number; me?: boolean }
interface LbEntry { pid: string; name: string; avatar: string; earnings: number }
interface LbMeta { week: string; lastWeek: { week: string; rows: LbEntry[] } | null; fame: { week: string; name: string; avatar: string; earnings: number }[] }
interface LbSeen { at: number; games: string[] }
export function weekKey(d = new Date()) {
  const s = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  s.setUTCDate(s.getUTCDate() - s.getUTCDay());
  return s.toISOString().slice(0, 10);
}
const weekEndsAt = (d = new Date()) => new Date(weekKey(d) + 'T00:00:00Z').getTime() + 7 * 864e5;
const GAME_ID_RE = /^(local|online)-[\w-]{4,64}$/;
const MIN_GAP_MS = 45_000;   // a game takes minutes: one result every 45 s at most

export class Board extends DurableObject<Env> {
  private async meta(): Promise<LbMeta> {
    const st = this.ctx.storage;
    const m = (await st.get<LbMeta>('meta')) ?? { week: weekKey(), lastWeek: null, fame: [] };
    if (m.week !== weekKey()) {
      // a new week: keep last week's top 100 and its champion, then start again from zero
      const week = await st.list<LbEntry>({ prefix: 'w:' });
      const rows = [...week.values()].filter((r) => r.earnings > 0).sort((a, b) => b.earnings - a.earnings);
      m.lastWeek = { week: m.week, rows: rows.slice(0, 100) };
      if (rows[0]) m.fame = [{ week: m.week, name: rows[0].name, avatar: rows[0].avatar, earnings: rows[0].earnings }, ...m.fame].slice(0, 52);
      m.week = weekKey();
      const keys = [...week.keys()];
      for (let i = 0; i < keys.length; i += 128) await st.delete(keys.slice(i, i + 128));
      await st.put('meta', m);
    }
    return m;
  }

  async result(pid: string, name: string, avatar: string, gameId: string, won: boolean, bet: number) {
    if (!bet || !GAME_ID_RE.test(gameId)) return { ok: true, counted: false };
    const st = this.ctx.storage;
    await this.meta();
    const seen = (await st.get<LbSeen>(`s:${pid}`)) ?? { at: 0, games: [] };
    if (seen.games.includes(gameId) || Date.now() - seen.at < MIN_GAP_MS) return { ok: true, counted: false };
    await st.put(`s:${pid}`, { at: Date.now(), games: [gameId, ...seen.games].slice(0, 30) });
    const delta = won ? prizeOf(bet) : -bet;
    const pic = AVATAR_RE.test(avatar) ? avatar : null;
    for (const k of [`w:${pid}`, `a:${pid}`]) {
      const e = (await st.get<LbEntry>(k)) ?? { pid, name, avatar: pic ?? 'c1', earnings: 0 };
      e.name = name; if (pic) e.avatar = pic;
      e.earnings = Math.max(0, e.earnings + delta);
      await st.put(k, e);
    }
    const rows = await this.sorted('w:');
    const rank = rows.findIndex((r) => r.pid === pid) + 1;
    return { ok: true, counted: true, rank: rank || null };
  }

  /** Last week's final places (player id → rank), for the "claim your reward" notification. */
  async lastWeekRanks(): Promise<{ week: string; ranks: Record<string, number> } | null> {
    const m = await this.meta();
    if (!m.lastWeek) return null;
    return { week: m.lastWeek.week, ranks: Object.fromEntries(m.lastWeek.rows.map((r, i) => [r.pid, i + 1])) };
  }

  /** a player changed their name (or picture): show the new one on the boards */
  async touch(pid: string, name: string, avatar: string | null) {
    const st = this.ctx.storage;
    for (const k of [`w:${pid}`, `a:${pid}`]) {
      const e = await st.get<LbEntry>(k);
      if (!e) continue;
      e.name = name; if (avatar && AVATAR_RE.test(avatar)) e.avatar = avatar;
      await st.put(k, e);
    }
  }

  private async sorted(prefix: string) {
    return [...(await this.ctx.storage.list<LbEntry>({ prefix })).values()].sort((a, b) => b.earnings - a.earnings);
  }

  async board(pid: string) {
    const m = await this.meta();
    const strip = (r: LbEntry): LbRow => ({ name: r.name, avatar: r.avatar, earnings: r.earnings, ...(r.pid === pid ? { me: true } : {}) });
    const week = await this.sorted('w:');
    const all = (await this.sorted('a:')).filter((r) => r.earnings > 0);
    const rankIn = (rows: LbEntry[]) => { const i = rows.findIndex((r) => r.pid === pid); return i < 0 ? null : i + 1; };
    const meWeek = week.find((r) => r.pid === pid);
    const meAll = all.find((r) => r.pid === pid);
    return {
      week: m.week, endsAt: weekEndsAt(),
      rows: week.slice(0, 100).map(strip),
      me: { rank: rankIn(week), earnings: meWeek?.earnings ?? 0 },
      lastWeek: m.lastWeek ? { week: m.lastWeek.week, rank: rankIn(m.lastWeek.rows), rows: m.lastWeek.rows.map(strip) } : null,
      fame: m.fame,
      allTime: all.slice(0, 100).map(strip),
      meAllTime: { rank: rankIn(all), earnings: meAll?.earnings ?? 0 },
    };
  }
}

// ---------------------------------------------------------------- Push
// Notifications, sent the standard web way (Web Push, encrypted end to end). The key that signs them is created inside
// this object the first time and never leaves it. Timed reminders are held back during the player's night (22:00–08:00
// their time). Each reminder is sent once per gift / spin / week; a phone that unsubscribed is forgotten.
type PushPrefs = { gift: boolean; spin: boolean; week: boolean; table: boolean };
interface PushReq { pid?: string; secret?: string; sub?: { endpoint?: string; keys?: { p256dh?: string; auth?: string } }; tz?: number; prefs?: Partial<PushPrefs>; nextGift?: number; nextSpin?: number }
interface PushSub {
  sub: { endpoint: string; keys: { p256dh: string; auth: string } };
  tz: number; prefs: PushPrefs;
  nextGift?: number; nextSpin?: number; sentGift?: number; sentSpin?: number;
  weekly?: { at: number; title: string; body: string };
  lastTableAt?: number;
}
const DEFAULT_PREFS: PushPrefs = { gift: true, spin: true, week: true, table: true };
const PUSH_CONTACT = 'https://crows-haven.vercel.app';
/** move a time out of the player's night (22:00–08:00 their local time) to 08:00 */
function daytime(at: number, tzOffsetMin: number) {
  const local = new Date(at - tzOffsetMin * 60e3);              // tz = Date.getTimezoneOffset() on their device
  const h = local.getUTCHours();
  if (h >= 8 && h < 22) return at;
  const d = new Date(local);
  if (h >= 22) d.setUTCDate(d.getUTCDate() + 1);
  d.setUTCHours(8, 0, 0, 0);
  return d.getTime() + tzOffsetMin * 60e3;
}

export class Push extends DurableObject<Env> {
  private async keys(): Promise<{ jwk: JsonWebKey; publicKey: string }> {
    const st = this.ctx.storage;
    let k = await st.get<{ jwk: JsonWebKey; publicKey: string }>('vapid');
    if (!k) {
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
      const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey) as JsonWebKey;
      const pub = new Uint8Array([4, ...fromB64url(jwk.x!), ...fromB64url(jwk.y!)]);
      k = { jwk: { ...jwk, alg: 'ES256' }, publicKey: b64url(pub) };
      await st.put('vapid', k);
    }
    return k;
  }
  async publicKey() { return (await this.keys()).publicKey; }

  async subscribe(pid: string, b: PushReq) {
    const e = b.sub?.endpoint, p256dh = b.sub?.keys?.p256dh, auth = b.sub?.keys?.auth;
    if (!e || !/^https:\/\//.test(e) || e.length > 1000 || !p256dh || !auth || p256dh.length > 200 || auth.length > 100) return { ok: false, message: 'Bad subscription' };
    const old = await this.ctx.storage.get<PushSub>(`s:${pid}`);
    const rec: PushSub = {
      ...old, sub: { endpoint: e, keys: { p256dh, auth } },
      tz: Math.max(-840, Math.min(840, Number(b.tz) || 0)),
      prefs: { ...DEFAULT_PREFS, ...old?.prefs, ...prefsFrom(b.prefs) },
    };
    this.times(rec, b);
    await this.ctx.storage.put(`s:${pid}`, rec);
    await this.plan();
    return { ok: true, prefs: rec.prefs };
  }
  async schedule(pid: string, b: PushReq) {
    const rec = await this.ctx.storage.get<PushSub>(`s:${pid}`);
    if (!rec) return { ok: false };
    if (b.prefs) rec.prefs = { ...rec.prefs, ...prefsFrom(b.prefs) };
    if (b.tz !== undefined) rec.tz = Math.max(-840, Math.min(840, Number(b.tz) || 0));
    this.times(rec, b);
    await this.ctx.storage.put(`s:${pid}`, rec);
    await this.plan();
    return { ok: true, prefs: rec.prefs };
  }
  async unsubscribe(pid: string) { await this.ctx.storage.delete(`s:${pid}`); return { ok: true }; }

  private times(rec: PushSub, b: PushReq) {
    const now = Date.now(), ok = (t: unknown) => typeof t === 'number' && t > now - 864e5 && t < now + 8 * 864e5;
    if (ok(b.nextGift)) rec.nextGift = b.nextGift;
    if (ok(b.nextSpin)) rec.nextSpin = b.nextSpin;
  }

  /** a table asks: tell this player something now (someone joined / the game is starting) — at most one every 2 minutes */
  async tableNudge(pid: string, title: string, body: string) {
    const rec = await this.ctx.storage.get<PushSub>(`s:${pid}`);
    if (!rec || !rec.prefs.table || (rec.lastTableAt && Date.now() - rec.lastTableAt < 120e3)) return;
    rec.lastTableAt = Date.now();
    await this.ctx.storage.put(`s:${pid}`, rec);
    await this.send(pid, rec, { title, body, tag: 'table' }, 300);
  }

  private async send(pid: string, rec: PushSub, payload: { title: string; body: string; tag: string }, ttl = 6 * 3600) {
    try {
      const { jwk, publicKey } = await this.keys();
      const r = await buildPush(rec.sub, { ...payload, url: '/#play' }, jwk, publicKey, PUSH_CONTACT, ttl);
      const res = await fetch(r.endpoint, { method: 'POST', headers: r.headers, body: r.body });
      console.log(`push ${payload.tag} → ${new URL(rec.sub.endpoint).host}: ${res.status}`);
      if (res.status === 404 || res.status === 410) await this.ctx.storage.delete(`s:${pid}`);   // the phone unsubscribed
      return res.ok;
    } catch (e) { console.log(`push ${payload.tag} failed: ${(e as Error).message}`); return false; }
  }

  /** when the next reminder is due (and the weekly check), wake up then */
  private async plan() {
    const now = Date.now();
    let next = nextWeekCheck(now);
    for (const rec of (await this.ctx.storage.list<PushSub>({ prefix: 's:' })).values()) {
      for (const t of this.due(rec)) next = Math.min(next, t);
    }
    const cur = await this.ctx.storage.getAlarm();
    const at = Math.max(now + 30e3, next);
    if (cur === null || cur > at || cur < now) await this.ctx.storage.setAlarm(at);
  }
  private due(rec: PushSub): number[] {
    const out: number[] = [];
    if (rec.prefs.gift && rec.nextGift && rec.sentGift !== rec.nextGift) out.push(daytime(rec.nextGift, rec.tz));
    if (rec.prefs.spin && rec.nextSpin && rec.sentSpin !== rec.nextSpin) out.push(daytime(rec.nextSpin, rec.tz));
    if (rec.prefs.week && rec.weekly) out.push(rec.weekly.at);
    return out;
  }

  async alarm() {
    const now = Date.now(), st = this.ctx.storage;
    // a new week: tell last week's top 100 they have a reward to claim
    const wk = weekKey();
    if ((await st.get<string>('weeklyDone')) !== wk && now >= new Date(wk + 'T00:00:00Z').getTime() + 5 * 60e3) {
      await st.put('weeklyDone', wk);
      const last = await this.env.BOARD.get(this.env.BOARD.idFromName('board')).lastWeekRanks();
      if (last) {
        for (const [key, rec] of await st.list<PushSub>({ prefix: 's:' })) {
          const rank = last.ranks[key.slice(2)];
          const reward = rank ? rewardFor(rank) : 0;
          if (!reward || !rec.prefs.week) continue;
          rec.weekly = { at: daytime(now, rec.tz), title: `You finished #${rank} last week! 🏆`, body: `Your ${reward.toLocaleString('en-US')} coin reward is waiting — open the leaderboard to claim it.` };
          await st.put(key, rec);
        }
      }
    }
    let sent = 0;
    for (const [key, rec] of await st.list<PushSub>({ prefix: 's:' })) {
      if (sent >= 300) break;   // the rest go on the next wake-up
      const pid = key.slice(2);
      let changed = false;
      if (rec.prefs.gift && rec.nextGift && rec.sentGift !== rec.nextGift && now >= daytime(rec.nextGift, rec.tz)) {
        rec.sentGift = rec.nextGift; changed = true; sent++;
        await this.send(pid, rec, { title: 'Your daily gift is ready 🎁', body: 'Free coins are waiting in Crows Haven — keep your streak going!', tag: 'gift' });
      }
      if (rec.prefs.spin && rec.nextSpin && rec.sentSpin !== rec.nextSpin && now >= daytime(rec.nextSpin, rec.tz)) {
        rec.sentSpin = rec.nextSpin; changed = true; sent++;
        await this.send(pid, rec, { title: 'Free spin ready 🎡', body: 'The Mega Bonus wheel is ready — spin it for free coins.', tag: 'spin' });
      }
      if (rec.weekly && now >= rec.weekly.at) {
        const w = rec.weekly; delete rec.weekly; changed = true; sent++;
        if (rec.prefs.week) await this.send(pid, rec, { title: w.title, body: w.body, tag: 'week' }, 24 * 3600 - 60);
      }
      if (changed && (await st.get(key))) await st.put(key, rec);
    }
    await this.plan();
  }
}
const prefsFrom = (p?: Partial<PushPrefs>): Partial<PushPrefs> => {
  const out: Partial<PushPrefs> = {};
  for (const k of ['gift', 'spin', 'week', 'table'] as const) if (typeof p?.[k] === 'boolean') out[k] = p[k];
  return out;
};
const nextWeekCheck = (now: number) => new Date(weekKey(new Date(now)) + 'T00:00:00Z').getTime() + 7 * 864e5 + 5 * 60e3;
/** the same rank rewards as Spade Haven's leaderboard (claimed in the game) */
const rewardFor = (rank: number) => (rank === 1 ? 50000 : rank === 2 ? 25000 : rank === 3 ? 10000 : rank <= 10 ? 5000 : rank <= 50 ? 2500 : rank <= 100 ? 1000 : 0);

// ---------------------------------------------------------------- Table
interface Player { pid: string; name: string; avatar: string; token: string; human: boolean; away: boolean; goneAt: number | null; missed: number; level: number }
interface TableData {
  id: string; target: number; bet?: number; isPrivate: boolean; code: string | null;
  /** made with "Create table": waits longer before the first computer player sits down, so others can find it */
  created?: boolean;
  g: CrowsState; players: (Player | null)[];
  fillAt: number | null; startAt: number | null; turnAt: number | null; botAt: number | null;
  collectAt: number | null; nextAt: number | null; closeAt: number | null; emptySince: number | null;
  key: string; ready: boolean[]; createdAt: number;
  /** "Start now" was pressed: computer players are sitting down one by one */
  filling?: boolean;
}
interface Att { seat: number }

const BASE = { FILL: 5_000, FILL_GAP: 5_000, CREATED_WAIT: 30_000, START: 600, TURN: 20_000, NEST: 40_000, BOT: 900, NEST_BOT: 1_500, COLLECT: 1_300, NEXT: 15_000, GRACE: 8_000, WAIT_GRACE: 120_000, EMPTY_CLOSE: 90_000, OVER_CLOSE: 120_000 };
const AVATAR_RE = /^(a|p|b|c|f|t)\d{1,3}$/;
const ALL_PORTRAITS = [...CROWS_PORTRAITS, ...BOT_PHOTOS];

export class Table extends DurableObject<Env> {
  private t: TableData | null = null;
  private ms: typeof BASE;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const k = Number(env.TIME_SCALE) > 0 ? Number(env.TIME_SCALE) : 1;
    this.ms = Object.fromEntries(Object.entries(BASE).map(([n, v]) => [n, Math.round(v * k)])) as typeof BASE;
    ctx.blockConcurrencyWhile(async () => { this.t = (await ctx.storage.get<TableData>('t')) ?? null; });
  }

  async init(id: string, target: number, isPrivate: boolean, code: string | null, bet = 0, created = false) {
    if (this.t) return;
    this.t = {
      id, target, bet, isPrivate, code, created,
      g: createGame({ target, bet, city: crowsCity(bet), isPrivate }, [null, null, null, null]),
      players: [null, null, null, null],
      fillAt: null, startAt: null, turnAt: null, botAt: null, collectAt: null, nextAt: null, closeAt: null, emptySince: Date.now(),
      key: '', ready: [false, false, false, false], createdAt: Date.now(),
    };
    await this.save();
    await this.schedule();
  }

  async fetch(_req: Request): Promise<Response> {
    if (!this.t) return new Response('This table no longer exists', { status: 404 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ seat: -1 } satisfies Att);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ----- helpers
  private async save() { if (this.t) await this.ctx.storage.put('t', this.t); }
  private lobby() { return this.env.LOBBY.get(this.env.LOBBY.idFromName('lobby')); }
  private send(ws: WebSocket, m: ServerMsg) { try { ws.send(JSON.stringify(m)); } catch { /* closed */ } }
  private sockets(seat?: number) {
    return this.ctx.getWebSockets().filter((w) => seat === undefined || (w.deserializeAttachment() as Att | null)?.seat === seat);
  }
  private isAway(p: Player, now = Date.now()) { return p.away || (p.goneAt !== null && now - p.goneAt > this.ms.GRACE); }
  private seated() { return this.t!.players.filter(Boolean).length; }
  private info(): TableInfo {
    const t = this.t!, now = Date.now();
    const turnTotal = t.g.phase === 'nest' ? this.ms.NEST : this.ms.TURN;
    return {
      tableId: t.id, code: t.code, isPrivate: t.isPrivate, target: t.target, bet: t.bet ?? 0,
      fillAt: t.fillAt, startAt: t.startAt, turnAt: t.turnAt, turnTotal, nextAt: t.nextAt,
      filling: !!t.filling,
      humans: t.players.map((p) => !!p?.human), away: t.players.map((p) => !!p && p.human && this.isAway(p, now)), ready: t.ready.slice(), now,
    };
  }
  private viewFor(seat: number) {
    const v = viewFor(this.t!.g, seat);
    // never send player ids to other players
    return { ...v, seats: v.seats.map((s, i) => (s ? { ...s, id: `seat${i}` } : null)) };
  }
  private broadcast() {
    if (!this.t) return;
    const info = this.info();
    for (const ws of this.sockets()) {
      const seat = (ws.deserializeAttachment() as Att | null)?.seat ?? -1;
      if (seat >= 0) this.send(ws, { t: 'state', view: this.viewFor(seat), info });
    }
  }
  private chat(seat: number, text: string) { for (const ws of this.sockets()) this.send(ws, { t: 'chat', seat, text }); }
  private botSays(seat: number, text: string, delay: number) { setTimeout(() => this.chat(seat, text), delay); }
  private seatFor(p: Player, i: number): Seat { return { id: `seat${i}`, name: p.name, avatar: p.avatar, level: p.level, bot: !p.human }; }
  private newBot(): Player {
    const used = new Set(this.t!.players.filter(Boolean).map((p) => p!.avatar));
    const free = ALL_PORTRAITS.filter((p) => !used.has(p.id));
    const b = pick(free.length ? free : ALL_PORTRAITS);
    return { pid: `bot:${crypto.randomUUID().slice(0, 8)}`, name: b.name, avatar: b.id, token: '', human: false, away: false, goneAt: null, missed: 0, level: 5 + Math.floor(Math.random() * 60) };
  }
  private putBot(i: number) {
    const t = this.t!;
    const b = this.newBot();
    t.players[i] = b;
    t.g = { ...t.g, seats: t.g.seats.map((s, j) => (j === i ? this.seatFor(b, i) : s)) };
  }
  private async report(joined = false) {
    const t = this.t!;
    const seats = t.players.map((p) => (p ? { name: p.name, avatar: p.avatar, bot: !p.human } : null));
    try { await this.lobby().update(t.id, this.seated(), t.g.phase !== 'waiting', joined, t.players.filter((p) => p?.human).length, seats, t.g.phase === 'gameOver'); } catch { /* lobby busy */ }
  }

  // ----- messages from players
  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (!this.t) { this.send(ws, { t: 'closed', reason: 'This table has closed.' }); ws.close(1000, 'closed'); return; }
    let m: ClientMsg;
    try { m = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)); } catch { return; }
    const t = this.t;
    const att = (ws.deserializeAttachment() as Att | null) ?? { seat: -1 };
    const seat = att.seat;
    const me = seat >= 0 ? t.players[seat] : null;

    if (m.t === 'hello') {
      if (seat >= 0) return;
      // coming back: the token from when you sat down gets your seat back
      let i = m.token ? t.players.findIndex((p) => p?.human && p.token === m.token) : -1;
      let joined = false;
      if (i < 0) {
        i = t.g.phase === 'waiting' ? t.players.findIndex((p) => !p) : -1;
        if (i < 0) { this.send(ws, { t: 'error', code: 'full', message: 'This table is full.' }); ws.close(1000, 'full'); return; }
        // only the name this player has registered (so nobody can show up under someone else's name)
        let name = `Player ${i + 1}`;
        try { name = (await this.env.NAMES.get(this.env.NAMES.idFromName('names')).nameFor(String(m.pid ?? ''), String(m.name ?? ''))) ?? name; } catch { /* names busy */ }
        if (t.players[i]) { this.send(ws, { t: 'error', code: 'full', message: 'This table is full.' }); ws.close(1000, 'full'); return; }   // taken while we looked
        const avatar = AVATAR_RE.test(String(m.avatar)) ? String(m.avatar) : 'a1';
        const p: Player = { pid: String(m.pid ?? '').slice(0, 64), name, avatar, token: crypto.randomUUID(), human: true, away: false, goneAt: null, missed: 0, level: 1 };
        t.players[i] = p;
        t.g = { ...t.g, seats: t.g.seats.map((s, j) => (j === i ? this.seatFor(p, i) : s)) };
        if (!t.isPrivate) t.fillAt = null;             // a person joined: fresh countdown for the next seat
        joined = true;
      }
      const p = t.players[i]!;
      p.away = false; p.goneAt = null; p.missed = 0;
      ws.serializeAttachment({ seat: i } satisfies Att);
      this.send(ws, { t: 'joined', seat: i, token: p.token, info: this.info() });
      await this.tick(true);
      if (joined) {
        await this.report(true);
        // anyone already sitting here who has switched away from the game gets a nudge
        for (const [j, q] of t.players.entries()) {
          if (j === i || !q?.human || this.sockets(j).length) continue;
          this.nudge(q.pid, `${p.name} joined your table`, 'Come back to Crows Haven — the game starts soon.');
        }
      }
      return;
    }
    if (!me || !me.human) return;
    me.away = false; me.goneAt = null;

    if (m.t === 'act') {
      const a = m.action as CrowsAction;
      if (!a || a.type === 'collect' || a.type === 'nextRound') return;   // the server does these
      if (t.g.turn !== seat && a.type !== 'redeal') { this.send(ws, { t: 'error', message: 'Not your turn' }); return; }
      try { t.g = applyAction(t.g, { ...a, seat } as CrowsAction); me.missed = 0; }
      catch (e) { this.send(ws, { t: 'error', message: e instanceof RuleError ? e.message : 'That move isn’t allowed' }); return; }
      await this.tick(true);
    } else if (m.t === 'chat') {
      if (!isCrowsChat(m.text)) return;
      this.chat(seat, m.text);
      const bots = t.players.map((p, i) => (p && !p.human ? i : -1)).filter((i) => i >= 0);
      if (bots.length && Math.random() < 0.45) this.botSays(pick(bots), pick(BOT_REPLY), 900 + Math.random() * 1400);
    } else if (m.t === 'start') {
      // computer players sit down one by one, 5 seconds apart (the first right away)
      if (t.g.phase !== 'waiting' || t.filling) return;
      t.filling = true;
      t.fillAt = Date.now();
      await this.tick(true);
    } else if (m.t === 'ready') {
      t.ready[seat] = true;
      await this.tick(true);
    } else if (m.t === 'leave') {
      if (t.g.phase === 'waiting') {
        t.players[seat] = null;
        t.g = { ...t.g, seats: t.g.seats.map((s, j) => (j === seat ? null : s)) };
      } else if (t.g.phase !== 'gameOver') {
        this.putBot(seat);                               // a computer player takes over the seat
      }
      ws.serializeAttachment({ seat: -1 } satisfies Att);
      ws.close(1000, 'left');
      await this.tick(true);
      await this.report();
    }
  }

  /** a notification to a player who isn't looking at the game right now (never holds up the table) */
  private nudge(pid: string, title: string, body: string) {
    if (!pid) return;
    this.ctx.waitUntil(this.env.PUSH.get(this.env.PUSH.idFromName('push')).tableNudge(pid, title, body).catch(() => {}));
  }

  async webSocketClose(ws: WebSocket) {
    if (!this.t) return;
    const seat = (ws.deserializeAttachment() as Att | null)?.seat ?? -1;
    const p = seat >= 0 ? this.t.players[seat] : null;
    if (p?.human && this.sockets(seat).filter((w) => w !== ws).length === 0) p.goneAt = Date.now();
    await this.tick(true);
  }
  async webSocketError(ws: WebSocket) { await this.webSocketClose(ws); }
  async alarm() { await this.tick(false); }

  // ----- the clock: countdowns, computer players, timeouts
  private async tick(changed: boolean) {
    if (!this.t) return;
    for (let i = 0; i < 60; i++) {
      const r = this.step(Date.now());
      if (r === 'closed') return;
      if (!r) break;
      changed = true;
    }
    if (changed) { await this.save(); this.broadcast(); }
    await this.schedule();
  }

  private async schedule() {
    const t = this.t;
    if (!t) return;
    const times = [t.fillAt, t.startAt, t.turnAt, t.botAt, t.collectAt, t.nextAt, t.closeAt,
      t.emptySince !== null ? t.emptySince + this.ms.EMPTY_CLOSE : null,
      ...t.players.map((p) => (p?.goneAt ? p.goneAt + this.ms.GRACE + 50 : null)),
      ...(t.g.phase === 'waiting' ? t.players.map((p) => (p?.goneAt ? p.goneAt + this.ms.WAIT_GRACE + 50 : null)) : [])].filter((x): x is number => x !== null);
    if (times.length) await this.ctx.storage.setAlarm(Math.max(Date.now() + 20, Math.min(...times)));
  }

  private async close(reason: string) {
    for (const ws of this.sockets()) { this.send(ws, { t: 'closed', reason }); try { ws.close(1000, 'closed'); } catch { /* gone */ } }
    const id = this.t!.id;
    this.t = null;
    await this.ctx.storage.deleteAll();
    try { await this.lobby().remove(id); } catch { /* ignore */ }
  }

  /** Does at most one thing that is due. Returns true if something changed, 'closed' if the table closed. */
  private step(now: number): boolean | 'closed' {
    const t = this.t!;
    const ms = this.ms;
    const due = (x: number | null) => x !== null && x <= now;

    if (due(t.closeAt)) { void this.close('This table has closed.'); return 'closed'; }
    // nobody here any more: close after a while
    const present = t.players.some((p) => p?.human && !this.isAway(p, now)) || this.sockets().length > 0;
    if (present) t.emptySince = null; else if (t.emptySince === null) t.emptySince = now;
    if (t.emptySince !== null && now - t.emptySince > ms.EMPTY_CLOSE) { void this.close('Everyone left the table.'); return 'closed'; }

    const g = t.g;
    if (g.phase === 'waiting') {
      // someone who lost connection before the game started gives their seat back — after 2 minutes, so a player who
      // switched apps on their phone keeps it (and gets a notification when someone joins or the game starts)
      const gone = t.players.findIndex((p) => p?.human && p.goneAt !== null && now - p.goneAt > ms.WAIT_GRACE);
      if (gone >= 0) { t.players[gone] = null; t.g = { ...g, seats: g.seats.map((s, j) => (j === gone ? null : s)) }; t.fillAt = null; void this.report(); return true; }
      if (t.players.every(Boolean)) {
        t.fillAt = null;
        if (t.startAt === null) { t.startAt = now + ms.START; return true; }
        if (due(t.startAt)) {
          t.startAt = null;
          t.g = startRound(g);
          for (const [j, q] of t.players.entries()) if (q?.human && !this.sockets(j).length) this.nudge(q.pid, 'Your game is starting!', 'The cards are being dealt at your Crows Haven table.');
          void this.report();
          t.players.forEach((p, i) => { if (p && !p.human && Math.random() < 0.5) this.botSays(i, pick(BOT_GREET), 800 + Math.random() * 2500); });
          return true;
        }
        return false;
      }
      t.startAt = null;
      if (t.players.some((p) => p?.human) && (t.filling || !t.isPrivate)) {
        // a table made with "Create table" gives other people 30 s to find it before the first computer player sits down
        const gap = t.filling ? ms.FILL_GAP : t.created && t.players.every((p) => !p || p.human) ? ms.CREATED_WAIT : ms.FILL;
        if (t.fillAt === null) { t.fillAt = now + gap; return true; }
        if (due(t.fillAt)) {
          this.putBot(t.players.findIndex((p) => !p));
          t.fillAt = t.players.every(Boolean) ? null : now + gap;
          void this.report();
          return true;
        }
      }
      return false;
    }

    const key = `${g.phase}|${g.round}|${g.turn}|${g.trick.length}|${g.bidLog.length}|${g.history.length}|${g.hands.reduce((n, h) => n + h.length, 0)}`;
    if (key !== t.key) {
      t.key = key;
      t.botAt = t.turnAt = t.collectAt = t.nextAt = null;
      t.ready = [false, false, false, false];
      if (g.phase === 'roundEnd' && Math.random() < 0.5) {
        const bots = t.players.map((p, i) => (p && !p.human ? i : -1)).filter((i) => i >= 0);
        const r = g.history[g.history.length - 1];
        if (bots.length && r) { const b = pick(bots); this.botSays(b, pick((sideOf(b) === sideOf(r.bidder)) === r.made ? BOT_MADE : BOT_SET), 700); }
      }
      return true;
    }

    if (g.phase === 'bidding' || g.phase === 'nest' || g.phase === 'playing') {
      const p = t.players[g.turn];
      const auto = !p || !p.human || this.isAway(p, now);
      if (auto) {
        if (t.botAt === null) { t.botAt = now + (g.phase === 'nest' ? ms.NEST_BOT : ms.BOT); t.turnAt = null; return true; }
        if (!due(t.botAt)) return false;
      } else {
        if (t.turnAt === null) { t.turnAt = now + (g.phase === 'nest' ? ms.NEST : ms.TURN); t.botAt = null; return true; }
        if (!due(t.turnAt)) return false;
        p.missed++;                                      // time ran out: the game plays for them
        if (p.missed >= 3) p.away = true;                // …and keeps playing for them until they come back
      }
      try { t.g = applyAction(g, botAction(g, g.turn)); } catch { t.g = applyAction(g, { type: 'pass', seat: g.turn }); }
      return true;
    }
    if (g.phase === 'trickEnd') {
      if (t.collectAt === null) { t.collectAt = now + ms.COLLECT; return true; }
      if (!due(t.collectAt)) return false;
      t.g = applyAction(g, { type: 'collect' });
      return true;
    }
    if (g.phase === 'roundEnd') {
      if (t.nextAt === null) { t.nextAt = now + ms.NEXT; return true; }
      const people = t.players.map((p, i) => (p?.human && !this.isAway(p, now) ? i : -1)).filter((i) => i >= 0);
      if (due(t.nextAt) || (people.length > 0 && people.every((i) => t.ready[i]))) { t.g = applyAction(g, { type: 'nextRound' }); return true; }
      return false;
    }
    if (g.phase === 'gameOver') {
      if (t.closeAt === null) { t.closeAt = now + ms.OVER_CLOSE; void this.report(); return true; }
    }
    return false;
  }
}
