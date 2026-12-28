// Spade Haven multiplayer server: public tables, private tables with invite codes,
// table chat, bots filling empty seats, and turn timers. Run: npm run server
import { randomBytes } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import { readFileSync, existsSync, statSync, createReadStream } from 'fs';
import { join, extname, normalize } from 'path';
import { TableRuntime } from '../shared/runtime';
import { isFreeChat } from '../shared/chat';
import { guardTyped } from './chatguard';
import { initChatLog, logChat } from './chatlog';
import type { ClientMsg, GlobalChatLine, PlayerHello, WhoRow, ServerMsg, TableSummary } from '../shared/protocol';
import { CHALLENGE_LOSS, CHALLENGE_WIN, CITIES, prizeFor, secondPrizeFor, seatsOfSide, type Mode, type PublicStats, type TableSettings } from '../shared/engine';
import { board, credit, debit, hasEarned, initLeaderboard, touch } from './leaderboard';
import { initAudit, noteWin } from './audit';
import { deleteRecord, getRecord, putRecord, storageKind } from './storage';
import { createHash } from 'crypto';
import { productById } from '../shared/products';
import { addCoins, balanceOf, earn, ensureWallet, escrowBet, initWallet, adoptEscrows, refundAllMine, refundEscrow, settleEscrow, spend, takeUpTo, walletClosing, walletOn } from './wallet';
import { checkName, createGuest, guestName, loadAccount, savedCoins, renameAccount, restoreByCode, saveProgress, verifyKey } from './accounts';
import * as friends from './friends';
import { AuthError, authConfig, changePassword, facebookSignIn, forgotPassword, googleSignIn, resetPassword, signIn, signUp } from './auth';
import { adminApi } from './admin';
import { unsubApi } from './announce';
import { trackApi } from './analytics';
import { deleteAccount } from './deleteAccount';
import { mailConfigured, sendMail } from './mail';
import { warmV6 } from './geo6';
import { noteGame } from './history';
import { SUSPENDED_MESSAGE, addReport, initModeration, isBanned, isDeviceBanned, isMuted, mutedMessage, flagLookalike, noteDevice, noteIp, sameDevice, strike, strikeCount } from './moderation';
import { cleanChat } from './profanity';
import { initPoll, pollView, pollVote } from './poll';
import { collectReferralCoins, initReferrals, redeemInvite, referralInfo } from './referrals';
import { claim, createCheckout, handleWebhook, chatAccessUntil, chatOpenUntil, chatOpenWindow, hasChatPass, initPayments, isFounder, founderInfo, isVip, paymentProvider, paymentsEnabled, paypalCapture, stripeConfirm } from './payments';

const PORT = Number(process.env.PORT || 8787);
const DIST = join(process.cwd(), 'dist');
// Public tables wait this long for real people before computer players take the empty seats.
const PUBLIC_FILL_MS = Number(process.env.FILL_MS || 12_000);
const TURN_MS = Number(process.env.TURN_MS || 12000);
const BID_MS = Number(process.env.BID_MS || 15000);   // bidding gets 15 s (playing a card stays 12 s)
const MAX_MISSED = Number(process.env.MAX_MISSED_TURNS || 3);

interface Room { id: string; code: string | null; hostId: string; removed?: Set<string>; reported?: Set<string>; rt: TableRuntime; clients: Set<Client>; createdAt: number; away?: Map<string, ReturnType<typeof setTimeout>>;
  /** game over: who has asked for / agreed to a rematch, and when the offer ends */
  rematch?: { votes: Set<string>; deadline: number; timer: ReturnType<typeof setTimeout>; done?: boolean };
  /** a rematch table: each person who said yes has their old seat held until they sit down */
  reserved?: Map<string, number>;
  /** people watching this public game (they have no seat and never see a hand) */
  watchers?: Set<Client>;
  /** players whose bet the server is holding for this table (server-side coins) */
  paid?: Set<string> }
const MAX_WATCHERS = 30;
/** A player whose connection drops mid-game keeps their seat this long (the turn timer plays for them meanwhile). */
const REJOIN_MS = 45_000;
/** A rematch offer stays open this long; a rematch table waits this long for everyone to sit before computer players take the held seats. */
const REMATCH_MS = 20_000;
/** Players who left (or were dropped from) a game in progress: their bet is lost, so a late return must not refund it. Only a table that vanished (server restart) refunds. */
const forfeits = new Set<string>();
const forfeit = (playerId: string, tableId: string) => { if (forfeits.size > 20_000) forfeits.clear(); forfeits.add(`${playerId}:${tableId}`); };
const inProgress = (r: Room) => r.rt.g.phase !== 'waiting' && r.rt.g.phase !== 'gameOver';
/** A player who leaves or drops out of a game in progress loses their bet on the boards too (their seat then goes to a computer player). */
const forfeitBoards = (r: Room, playerId: string) => {
  const g = r.rt.g;
  const i = g.seats.findIndex((x) => x && !x.bot && x.id === playerId);
  if (i < 0) return;
  const nil = g.bids?.[i] === 0;   // bid nil or blind nil this round and walked away: 1.5x the bet comes off the boards
  debit(g.seats[i]!, nil ? Math.round(g.settings.bet * 1.5) : g.settings.bet);
};

/** Tell every connection of this player what their server-side balance is. */
function pushWallet(id: string, coins: number | null, note?: string) {
  if (coins === null) return;
  for (const c of clients) if (c.player?.id === id) send(c, { t: 'wallet', coins, ...(note ? { note } : {}) });
}
/** Work out (once, from their saved account) and send a player's balance. */
async function walletHello(c: Client) {
  const p = c.player;
  if (!p || !walletOn()) return;
  await c.auth;
  if (c.player !== p || !c.verified) return;
  const coins = await ensureWallet(p.id, await savedCoins(p.id).catch(() => null), p.stats?.coins ?? null);
  pushWallet(p.id, coins);
}
/** A player leaves a table (or is dropped from it). Before the game starts their bet is handed back; after it started it is lost, plus half a bet more for walking out on a nil. */
function walletLeave(r: Room, id: string) {
  if (!r.paid?.has(id) || walletClosing()) return;
  r.paid.delete(id);
  const g = r.rt.g;
  if (g.phase === 'gameOver') return;
  const seat = g.seats.findIndex((x) => x && !x.bot && x.id === id);
  // Challenge Play: walking out of a started game is a loss, which costs one more bet on top of the held one
  const extra = g.settings.challenge ? (g.phase !== 'waiting' ? g.settings.bet : 0) : g.phase !== 'waiting' && seat >= 0 && g.bids?.[seat] === 0 ? Math.round(g.settings.bet * 0.5) : 0;
  const waiting = g.phase === 'waiting';
  void (async () => {
    if (waiting) { pushWallet(id, await refundEscrow(id)); if (g.settings.challenge) await challengeBump(id, -1); }   // the game never started: the try is given back
    else { await settleEscrow(id); if (extra) pushWallet(id, await takeUpTo(id, extra)); if (g.settings.challenge && seat >= 0) boardNote(id, (g.seats[seat]?.name ?? 'Player').slice(0, 24), false, g.settings.bet); }
  })().catch((e) => console.error('wallet leave', e));
}
/** The game is over: pay the winners (and 2nd place in solo, who gets the bet back) and close the held bets. */
function walletPayout(r: Room, winnerSeats: Set<number>, second: number) {
  if (!r.paid?.size || walletClosing()) return;
  const g = r.rt.g;
  const ids = [...r.paid]; r.paid.clear();
  for (const id of ids) void (async () => {
    const seat = g.seats.findIndex((x) => x && !x.bot && x.id === id);
    const prize = seat >= 0 && winnerSeats.has(seat) ? Math.round(prizeFor(g.settings) * (isVip(id) ? 1.1 : 1)) : seat >= 0 && seat === second ? secondPrizeFor(g.settings) : 0;
    if (g.settings.challenge) {
      // Challenge Play: a win pays 4x the bet; a loss costs one more bet on top of the held one (2x in all)
      const won = seat >= 0 && winnerSeats.has(seat);
      boardNote(id, (g.seats[seat]?.name ?? 'Player').slice(0, 24), won, g.settings.bet);
      for (const c of clients) if (c.player?.id === id) send(c, { t: 'challengeResult', won, bet: g.settings.bet, paid: g.settings.bet * CHALLENGE_WIN, lost: g.settings.bet * CHALLENGE_LOSS });
      const paid = won ? await addCoins(id, g.settings.bet * CHALLENGE_WIN) : await balanceOf(id);
      await settleEscrow(id);
      if (won) pushWallet(id, paid, `Challenge Play won! You were paid ${(g.settings.bet * CHALLENGE_WIN).toLocaleString('en-US')} coins.`);
      else pushWallet(id, await takeUpTo(id, g.settings.bet * (CHALLENGE_LOSS - 1)), `Challenge Play lost: ${(g.settings.bet * CHALLENGE_LOSS).toLocaleString('en-US')} coins in all.`);
      return;
    }
    const coins = prize > 0 ? await addCoins(id, prize) : await balanceOf(id);
    await settleEscrow(id);
    pushWallet(id, coins);
  })().catch((e) => console.error('wallet payout', e));
}
/** verified = the connection proved it owns the account (key), which friends need; auth = that check in progress */
interface Client { since: number; seen?: { t: number; k: string }[]; sig?: string; ip?: string; gchat?: boolean; gchatAt?: number[]; watching?: { room: Room; unsub: () => void }; ws: WebSocket; player: PlayerHello | null; room: Room | null; unsub: (() => void) | null; verified: boolean; auth: Promise<void> | null; fops: number[]; gifts: number[]; chats: number[]; seating?: boolean }

// ---- lobby-wide chat: one shared room for everyone who has it open (the last 60 lines are kept in memory only) ----
const gchatLog: GlobalChatLine[] = [];
let gchatSeq = 0;

const healthLogs = new WeakMap<object, number>();   // how many health lines a connection has logged (capped)
const rooms = new Map<string, Room>();
const clients = new Set<Client>();
let roomSeq = 0;

const send = (c: Client, m: ServerMsg) => { if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(m)); };

// ---- friends: who is online, and keeping everyone's friends screen up to date ----
const isOnline = (id: string) => { for (const c of clients) if (c.verified && c.player?.id === id) return true; return false; };
async function pushSocial(id: string) {
  const targets = [...clients].filter((c) => c.verified && c.player?.id === id);
  if (!targets.length) return;
  try { const v = await friends.view(id, isOnline); for (const c of targets) send(c, { t: 'social', ...v }); } catch (e) { console.error('friends view', e); }
}
/** This player came online or went offline: their friends and people with open requests see it straight away. */
async function presenceChanged(id: string) {
  try { for (const r of await friends.relatives(id)) void pushSocial(r); } catch (e) { console.error('friends presence', e); }
}
async function friendOp(c: Client, m: ClientMsg) {
  try {
    await c.auth;
    const id = c.player?.id;
    if (!c.verified || !id) return send(c, { t: 'friendMsg', ok: false, message: 'Continue as a guest or sign in to use friends.' });
    const now = Date.now();
    c.fops = c.fops.filter((t) => now - t < 60_000);
    if (c.fops.length >= 15) return send(c, { t: 'friendMsg', ok: false, message: 'Slow down a little — try again in a minute.' });
    c.fops.push(now);
    let r: friends.Result;
    if (m.t === 'friendRequest') r = await friends.request(id, { name: m.name === undefined ? undefined : String(m.name).slice(0, 40), id: m.id === undefined ? undefined : String(m.id).slice(0, 64) });
    else if (m.t === 'friendRespond') r = await friends.respond(id, String(m.id).slice(0, 64), !!m.accept);
    else if (m.t === 'friendRemove') r = await friends.remove(id, String(m.id).slice(0, 64));
    else if (m.t === 'friendCancel') r = await friends.cancel(id, String(m.id).slice(0, 64));
    else return;
    send(c, { t: 'friendMsg', ok: r.ok, message: r.message });
    for (const n of r.notes) for (const x of clients) if (x.verified && x.player?.id === n.to) send(x, { t: 'friendMsg', ok: true, message: n.text });
    for (const t of new Set(r.touched)) void pushSocial(t);
  } catch (e) {
    console.error('friends', e);
    send(c, { t: 'friendMsg', ok: false, message: 'Friends are unavailable right now. Please try again.' });
  }
}

/** Everyone who is connected right now (one row per person, suspended people left out): name and picture only. People in the lobby first. */
function whoList(): { t: 'gwhoList'; people: WhoRow[]; total: number } {
  const seen = new Map<string, WhoRow>();
  for (const cl of clients) {
    const pl = cl.player;
    if (!pl || isBanned(pl.id)) continue;
    const row: WhoRow = { id: pl.id, name: pl.name, avatar: pl.avatar, at: cl.room ? 'table' : 'lobby' };
    const old = seen.get(pl.id);
    if (!old || (old.at === 'table' && row.at === 'lobby')) seen.set(pl.id, row);
  }
  const people = [...seen.values()].sort((a, b) => (a.at === b.at ? a.name.localeCompare(b.name) : a.at === 'lobby' ? -1 : 1));
  return { t: 'gwhoList', people: people.slice(0, 150), total: people.length };
}
function onlineCounts(): Record<Mode, number> & { total: number; lobby: number } {
  // real people only: seated humans per mode, people in the lobby (connected, not at a table), and everyone connected
  const o = { solo: 0, partners: 0, total: 0, lobby: 0 };
  for (const r of rooms.values()) o[r.rt.g.settings.mode] += r.rt.humanCount();
  const ids = new Set<string>(), lobby = new Set<string>();
  for (const c of clients) if (c.player) { ids.add(c.player.id); if (!c.room) lobby.add(c.player.id); }
  o.total = ids.size; o.lobby = lobby.size;
  return o;
}

function summaries(): TableSummary[] {
  return [...rooms.values()]
    .filter((r) => !r.code && r.rt.humanCount() > 0 && r.rt.g.phase !== 'gameOver') // only tables with real people
    .map((r) => ({
      id: r.id, settings: r.rt.g.settings, players: r.rt.g.seats.filter(Boolean).length, humans: r.rt.humanCount(), phase: r.rt.g.phase,
      seats: r.rt.g.seats.map((s) => (s ? { name: s.name, avatar: s.avatar, bot: !!s.bot, level: s.level } : null)),
    }));
}

function sanitize(s: TableSettings): TableSettings {
  const mode: Mode = s.mode === 'solo' ? 'solo' : 'partners';
  const bet = Math.max(100, Math.min(2_000_000, Math.round(Number(s.bet) || 100)));
  const maxPoints = [100, 150, 200, 250, 300, 350, 400, 500].includes(s.maxPoints) ? s.maxPoints : 100;
  const minPoints = [-100, -150, -200, -250, -300].includes(s.minPoints) ? s.minPoints : -100;
  return { mode, bet, maxPoints, minPoints, city: String(s.city || 'New York').slice(0, 24), isPrivate: !!s.isPrivate };
}

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c = '';
  do { c = Array.from({ length: 5 }, () => A[Math.floor(Math.random() * A.length)]).join(''); } while ([...rooms.values()].some((r) => r.code === c));
  return c;
}

function createRoom(settings: TableSettings, hostId: string, isPrivate: boolean, restore?: { id: string; code: string | null }): Room {
  let id = restore?.id ?? `t${++roomSeq}`;
  while (!restore && rooms.has(id)) id = `t${++roomSeq}`;   // tables carried over from the previous server run keep their numbers
  const rt = new TableRuntime({ ...settings, isPrivate }, {
    hostId, botSpeed: Number(process.env.BOT_SPEED || 1), fillBotsAfterMs: isPrivate ? null : PUBLIC_FILL_MS, turnTimeoutMs: TURN_MS, bidTimeoutMs: BID_MS, maxMissedTurns: MAX_MISSED,
    onInactive: (_seat, playerId) => {
      for (const c of room.clients) if (c.player?.id === playerId) {
        send(c, { t: 'kicked', reason: `You missed ${MAX_MISSED} turns this game, so you were disconnected from the table.` });
        leave(c, false);
      }
    },
  });
  const room: Room = { id, code: restore ? restore.code : isPrivate ? makeCode() : null, hostId, rt, clients: new Set(), createdAt: Date.now() };
  rooms.set(id, room);
  rt.onGameOver = (g) => {
    // credit real winners on the weekly leaderboard (server-authoritative for online games)
    const prize = prizeFor(g.settings);
    const solo = g.settings.mode === 'solo';
    // the boards credit stakes, not the full payout, so totals stay low: partners winners get the stake (50,000 table = 50,000 each);
    // solo is harder (1 of 4), so the winner gets 1.8x the stake (90,000) and 2nd place gets their stake (50,000). The coins paid by the wallet are unchanged.
    const boardWin = Math.round(g.settings.bet * (solo ? 1.8 : 1));
    const winnerSeats = new Set<number>();
    for (const side of g.winners) for (const seat of seatsOfSide(g.settings.mode, side)) {
      winnerSeats.add(seat);
      const s = g.seats[seat];
      if (s && !s.bot) { credit(s, g.settings.challenge ? g.settings.bet * (CHALLENGE_WIN - 1) : boardWin); if (!g.settings.challenge) noteWin(s.id, 'online', prize); }   // Challenge wins also count on the main weekly board, at the profit (payout minus entry)
    }
    // solo: 2nd place gets their bet back in coins (their client refunds it) and the stake on the board; third and fourth lose the stake from the board
    const second = !g.settings.challenge && solo && g.placements?.length > 1 && !winnerSeats.has(g.placements[1]) ? g.placements[1] : -1;
    const sec = second >= 0 ? g.seats[second] : null;
    if (sec && !sec.bot) credit(sec, g.settings.bet);
    if (winnerSeats.size) g.seats.forEach((s, seat) => { if (s && !s.bot && !winnerSeats.has(seat) && seat !== second) debit(s, g.settings.challenge ? g.settings.bet * CHALLENGE_LOSS : g.settings.bet); });   // Challenge: a loss takes off 2x the entry, the same as the coins
    // the server keeps every human player's game in their history (a win, 2nd place in solo, or a loss)
    g.seats.forEach((s, seat) => { if (s && !s.bot && s.id) noteGame(s.id, { t: Date.now(), m: g.settings.mode, b: g.settings.bet, c: String(g.settings.city ?? ''), ch: g.settings.challenge ? 1 : 0, r: winnerSeats.has(seat) ? 'W' : seat === second ? '2' : 'L' }); });
    walletPayout(room, winnerSeats, second);
    setTimeout(() => { if (room.clients.size === 0) closeRoom(room); }, 60_000);
  };
  return room;
}

function stopWatching(c: Client, notify = false) {
  const w = c.watching; if (!w) return;
  w.unsub(); w.room.watchers?.delete(c); c.watching = undefined;
  if (notify) send(c, { t: 'left' });
}
function closeRoom(r: Room) { for (const w of [...(r.watchers ?? [])]) { send(w, { t: 'tableGone' }); stopWatching(w); } if (r.rematch) clearTimeout(r.rematch.timer); r.rt.destroy(); rooms.delete(r.id); for (const t of r.away?.values() ?? []) clearTimeout(t); }

/** The real players still on this finished table's screen, in seat order. */
function presentHumans(r: Room) {
  const seen = new Set<string>();
  const out: { c: Client; id: string; seat: number }[] = [];
  for (const c of r.clients) {
    const id = c.player?.id;
    if (!id || seen.has(id)) continue;
    const seat = r.rt.g.seats.findIndex((s) => s?.id === id && !s.bot);
    if (seat >= 0) { seen.add(id); out.push({ c, id, seat }); }
  }
  return out.sort((a, b) => a.seat - b.seat);
}

function broadcastRematch(r: Room, cancelled = false) {
  const here = presentHumans(r);
  const msg: ServerMsg = { t: 'rematch', votes: here.filter((h) => r.rematch?.votes.has(h.id)).map((h) => h.seat), humans: here.map((h) => h.seat), deadline: r.rematch?.deadline ?? 0, ...(cancelled ? { cancelled: true } : {}) };
  for (const h of here) send(h.c, msg);
}

/** Everyone present said yes (or the offer ran out): build a private table with the same settings and hold each yes-voter's old seat. Computer players take the other seats. */
function finishRematch(r: Room) {
  if (!r.rematch || r.rematch.done) return;
  clearTimeout(r.rematch.timer);
  const voters = presentHumans(r).filter((h) => r.rematch!.votes.has(h.id));
  if (voters.length < 2) { r.rematch = undefined; broadcastRematch(r, true); return; }
  r.rematch.done = true;
  // the deal moves on: the next yes-voter after the old host deals first
  const oldHost = r.rt.g.seats.findIndex((s) => s?.id === r.hostId);
  const order = voters.slice().sort((a, b) => ((a.seat - oldHost + 3) % 4) - ((b.seat - oldHost + 3) % 4));
  const room2 = createRoom({ ...r.rt.g.settings, isPrivate: true }, order[0].id, true);
  room2.reserved = new Map(voters.map((v) => [v.id, v.seat]));
  room2.rt.seatBots([0, 1, 2, 3].filter((i) => !voters.some((v) => v.seat === i)));
  for (const v of voters) send(v.c, { t: 'rematchTo', code: room2.code! });
  // someone who never arrives: their held seat goes to a computer player so the others aren't left waiting; an empty table is dropped
  setTimeout(() => {
    room2.reserved = undefined;
    if (room2.rt.humanCount() === 0) closeRoom(room2);
    else if (room2.rt.g.phase === 'waiting') room2.rt.fillWithBots(400);
  }, REMATCH_MS);
}

/** Connection dropped: during a game hold the seat for a while so the player can come back. */
function dropped(c: Client) {
  const r = c.room, id = c.player?.id;
  const phase = r?.rt.g.phase;
  if (!r || !id || phase === 'waiting' || phase === 'gameOver') return leave(c, false);
  c.unsub?.(); c.unsub = null; r.clients.delete(c); c.room = null;
  armAway(r, id, REJOIN_MS);
}
/** Hold a player's seat for `ms` while their connection is away; after that a computer player takes it. */
function armAway(r: Room, id: string, ms: number) {
  r.away ??= new Map();
  clearTimeout(r.away.get(id));
  r.away.set(id, setTimeout(() => {
    r.away?.delete(id);
    if (![...r.clients].some((x) => x.player?.id === id)) { if (inProgress(r)) { forfeit(id, r.id); forfeitBoards(r, id); } walletLeave(r, id); r.rt.removeHuman(id); if (r.rt.humanCount() === 0) closeRoom(r); }
  }, ms));
}

// ---- restarts for an update: games in progress are saved when the old server is told to stop, and carried on by the new one ----
const HANDOFF = 'handoff';
const HANDOFF_WINDOW_MS = 40_000;   // the new server waits this long for the old one's saved games (people reconnecting wait for it too)
const BOOT_AT = Date.now();
const BOOT_ID = `${BOOT_AT.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let handoffDone = false;
let draining = false;   // this server is stopping: nothing more is accepted (what was saved must stay what the new server carries on from)
interface SavedRoom { id: string; code: string | null; hostId: string; removed: string[]; reported: string[]; paid: string[]; createdAt: number; humans: string[]; st: ReturnType<TableRuntime['exportState']> }
interface Handoff { at: number; boot: string; rooms: SavedRoom[] }

/** Save every game that is being played. Returns the ids of the players whose held bet moves on with their game. */
async function saveHandoff(): Promise<Set<string>> {
  const kept = new Set<string>();
  const list: SavedRoom[] = [];
  for (const r of rooms.values()) {
    const ph = r.rt.g.phase;
    if (ph === 'waiting' || ph === 'gameOver') continue;
    const humans = r.rt.g.seats.filter((x) => x && !x.bot).map((x) => x!.id);
    if (!humans.length) continue;
    list.push({ id: r.id, code: r.code, hostId: r.hostId, removed: [...(r.removed ?? [])], reported: [...(r.reported ?? [])], paid: [...(r.paid ?? [])], createdAt: r.createdAt, humans, st: r.rt.exportState() });
    for (const id of r.paid ?? []) kept.add(id);
  }
  if (!list.length) return kept;
  await putRecord(HANDOFF, { at: Date.now(), boot: BOOT_ID, rooms: list } satisfies Handoff);
  return kept;
}

/** The first seconds of a new server run: pick up the games the old server saved. */
function startHandoffWatch() {
  const tick = async () => {
    if (handoffDone) return;
    try {
      const h = await getRecord<Handoff>(HANDOFF);
      if (h && h.boot !== BOOT_ID && Date.now() - h.at < 120_000) {
        await deleteRecord(HANDOFF);
        await restoreRooms(h);
        handoffDone = true;
        return;
      }
    } catch (e) { console.error('handoff', e); }
    if (Date.now() - BOOT_AT > HANDOFF_WINDOW_MS) { handoffDone = true; return; }
    setTimeout(() => void tick(), 600);
  };
  void tick();
}
async function restoreRooms(h: Handoff) {
  let n = 0;
  for (const sr of h.rooms) {
    try {
      const st = sr.st;
      if (rooms.has(sr.id)) { for (const id of sr.paid) await refundEscrow(id).catch(() => null); continue; }   // number already taken: end that game the old way (bets back)
      const room = createRoom(st.g.settings, sr.hostId, !!st.g.settings.isPrivate, { id: sr.id, code: sr.code });
      room.createdAt = sr.createdAt;
      room.removed = new Set(sr.removed); room.reported = new Set(sr.reported);
      if (sr.paid.length) { room.paid = new Set(sr.paid); await adoptEscrows(sr.paid, st.g.settings.bet, room.id); }
      for (const id of sr.humans) armAway(room, id, REJOIN_MS + 30_000);   // everyone is reconnecting: a little longer than usual
      room.rt.importState(st);
      n++;
    } catch (e) { console.error('restore room', sr.id, e); }
  }
  if (n) console.log(`handoff: carried on ${n} game(s) from the previous server run`);
}

/** A returning player takes their seat back. */
function rejoin(c: Client, tableId: string, tries = 0) {
  if (!handoffDone && !rooms.has(String(tableId)) && tries < 80) { setTimeout(() => { if (c.ws.readyState === WebSocket.OPEN) rejoin(c, tableId, tries + 1); }, 500); return; }   // the new server may still be picking up the old one's games
  const r = rooms.get(String(tableId)), id = c.player?.id;
  const seat = r && id ? r.rt.g.seats.findIndex((s) => s?.id === id && !s.bot) : -1;
  if (!r || !id || seat < 0) return send(c, { t: 'tableGone', forfeit: !!id && forfeits.has(`${id}:${String(tableId)}`) });
  clearTimeout(r.away?.get(id)); r.away?.delete(id);
  for (const other of [...r.clients]) if (other !== c && other.player?.id === id) { other.unsub?.(); r.clients.delete(other); other.room = null; }
  c.room = r; r.clients.add(c);
  send(c, { t: 'joined', tableId: r.id, seat, code: r.code, host: r.hostId === id, settings: r.rt.g.settings, ...(r.paid?.has(id) ? { wallet: true } : {}) });
  c.unsub = r.rt.subscribe(id, seat, (snap) => send(c, { t: 'snap', snap }));
}

/** Sits the player down. Returns the seat, or -1 (after telling them why). */
function seatNow(c: Client, room: Room, paid: boolean): number {
  const p = c.player!;
  if (browserConflict(room, p.id)) { send(c, { t: 'error', message: 'Another account from this browser is already at this table. Please choose a different table.' }); return -1; }
  const held = room.reserved?.get(p.id);   // a rematch table keeps your old seat (and so your team) for you
  // seats kept for the people from the last game are off limits to everyone else
  const heldForOthers = held === undefined ? [...(room.reserved?.values() ?? [])] : [];
  const seat = room.rt.addHuman(p, held, heldForOthers);
  if (seat < 0) { send(c, { t: 'error', message: heldForOthers.length ? 'Those seats are being held for the players from the last game' : 'Table is full or already started' }); return -1; }
  room.reserved?.delete(p.id);
  if (paid) (room.paid ??= new Set()).add(p.id);
  c.room = room;
  room.clients.add(c);
  if (!room.rt.g.settings.isPrivate && c.sig && c.ip) for (const o of room.clients) if (o !== c && o.player && o.player.id !== p.id && o.ip === c.ip && o.sig === c.sig) flagLookalike(o.player.id, o.player.name, p.id, p.name);   // owner's note only
  send(c, { t: 'joined', tableId: room.id, seat, code: room.code, host: room.hostId === p.id, settings: room.rt.g.settings, ...(paid ? { wallet: true } : {}) });
  c.unsub = room.rt.subscribe(p.id, seat, (snap) => send(c, { t: 'snap', snap }));
  return seat;
}

/** Is another account from the same browser already sitting at this table? One person must not play against their own accounts. */
const browserConflict = (room: Room, id: string) => room.rt.g.seats.some((s) => !!s && !s.bot && sameDevice(s.id, id));

// ---------------- Challenge Play ----------------
const CHALLENGE = { perDay: 10, minBet: 50_000, maxBet: 2_000_000, minPlayed: Number(process.env.CHALLENGE_MIN_PLAYED ?? 20) };
/** The day for the daily limit: it starts again at midnight Eastern. */
const challengeDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const CHALLENGE_BETS = [50_000, 100_000, 250_000, 500_000, 1_000_000, 2_000_000];
const challengeKey = (id: string) => `challenge3-${createHash('sha256').update(id).digest('hex').slice(0, 24)}-${challengeDay()}`;
async function challengeUsed(id: string) { return (await getRecord<{ n: number }>(challengeKey(id)).catch(() => null))?.n ?? 0; }
async function challengeBump(id: string, d = 1) { await putRecord(challengeKey(id), { n: Math.max(0, (await challengeUsed(id)) + d) }); }
// weekly Challenge board: net coins won this week (Monday to Sunday, Eastern). Names only.
interface CBoard { rows: Record<string, { name: string; wins: number; played: number; net: number }> }
const eastern = () => new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
function boardWeek() { const d = eastern(); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); d.setHours(0, 0, 0, 0); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; }
function boardEndsAt() { const d = eastern(); const nowE = d.getTime(); d.setDate(d.getDate() - ((d.getDay() + 6) % 7) + 7); d.setHours(0, 0, 0, 0); return Date.now() + (d.getTime() - nowE); }
let boardChain: Promise<unknown> = Promise.resolve();
function boardNote(id: string, name: string, won: boolean, bet: number) {
  boardChain = boardChain.then(async () => {
    const key = `challengeboard-${boardWeek()}`;
    const b = (await getRecord<CBoard>(key).catch(() => null)) ?? { rows: {} };
    const hid = createHash('sha256').update(id).digest('hex').slice(0, 16);
    const r = b.rows[hid] ?? { name, wins: 0, played: 0, net: 0 };
    r.name = name; r.played++; if (won) r.wins++; r.net += won ? bet * (CHALLENGE_WIN - 1) : -bet * CHALLENGE_LOSS;
    b.rows[hid] = r; await putRecord(key, b);
  }).catch((e) => console.error('challenge board', e));
}
async function boardRows() {
  const b = await getRecord<CBoard>(`challengeboard-${boardWeek()}`).catch(() => null);
  return Object.values(b?.rows ?? {}).filter((r) => r.net > 0).sort((a, b2) => b2.net - a.net).slice(0, 10);
}
function challengeInfoMsg(left: number, experienced = false): ServerMsg { return { t: 'challengeInfo', left, max: CHALLENGE.perDay, minBet: CHALLENGE.minBet, maxBet: CHALLENGE.maxBet, minPlayed: experienced ? 0 : CHALLENGE.minPlayed }; }
/** Everything a player must pass to sit at a Challenge Play table (to start one or to join one). Returns the reason in words, or null. */
async function challengeGate(c: Client, p: PlayerHello, bet: number): Promise<string | null> {
  if (!walletOn()) return 'Challenge Play is not available right now.';
  if ((p.stats?.played ?? 0) < CHALLENGE.minPlayed && !hasEarned(p.id)) return `Challenge Play opens after you have played ${CHALLENGE.minPlayed} games.`;
  await c.auth;
  if (c.player !== p || !c.verified) return 'Your account could not be verified. Close and reopen the game, then try again.';
  if ((await challengeUsed(p.id)) >= CHALLENGE.perDay) return `You have used your ${CHALLENGE.perDay} Challenge Plays for today. They come back at midnight Eastern.`;
  await ensureWallet(p.id, await savedCoins(p.id).catch(() => null), p.stats?.coins ?? null);
  if (((await balanceOf(p.id)) ?? 0) < bet * CHALLENGE_LOSS) return `You need at least ${(bet * CHALLENGE_LOSS).toLocaleString('en-US')} coins to enter, because a loss costs ${CHALLENGE_LOSS}x the entry.`;
  return null;
}
/** Challenge Play is Partners only. The table is open in the lobby so a real partner can join; computer players fill the empty seats after the usual short wait. */
function startChallenge(c: Client, betIn: number) {
  const p = c.player;
  if (!p) return send(c, { t: 'error', message: 'Say hello first' });
  const bet = Math.round(Number(betIn));
  if (!CHALLENGE_BETS.includes(bet)) return send(c, { t: 'error', message: 'Choose one of the entries on the card.' });
  if (c.room) return send(c, { t: 'error', message: 'You are already sitting at a table' });
  if (c.seating) return;
  void (async () => {
    const why = await challengeGate(c, p, bet);
    if (why) return send(c, { t: 'error', message: why });
    if (c.player !== p || c.room) return;
    seatClient(c, createRoom({ mode: 'partners', bet, minPoints: -100, maxPoints: 100, city: 'Chicago', isPrivate: false, challenge: true }, p.id, false));
  })().catch((e) => { console.error('challenge', e); send(c, { t: 'error', message: 'Could not start Challenge Play. Try again.' }); });
}

function seatClient(c: Client, room: Room) {
  if (!c.player) return send(c, { t: 'error', message: 'Say hello first' });
  if (room.removed?.has(c.player.id)) return send(c, { t: 'error', message: 'The owner of that table removed you, so you cannot join it again.' });
  if (browserConflict(room, c.player.id)) return send(c, { t: 'error', message: 'Another account from this browser is already at this table. Please choose a different table.' });
  stopWatching(c);
  leave(c, false);
  if (!walletOn()) { seatNow(c, room, false); return; }
  // server-side coins: the bet is taken now and held until the game ends
  if (c.seating) return;
  c.seating = true;
  const p = c.player;
  void (async () => {
    const t0 = Date.now();
    await c.auth;
    const tAuth = Date.now() - t0;
    if (c.player !== p || !c.verified) { send(c, { t: 'error', message: 'Your account could not be verified. Close and reopen the game, then try again.' }); return; }
    const bet = room.rt.g.settings.bet;
    // fast path: a player who already has a wallet just has the bet taken (2 database calls). Only a first-time or empty wallet looks up the saved account.
    const t1 = Date.now();
    let left = await escrowBet(p.id, bet, room.id);
    const tBet = Date.now() - t1;
    if (left === -1 && (await balanceOf(p.id)) === null) {
      await ensureWallet(p.id, await savedCoins(p.id).catch(() => null), p.stats?.coins ?? null);
      left = await escrowBet(p.id, bet, room.id);
    }
    if (left < 0) {
      send(c, { t: 'error', message: left === -2 ? 'You are already sitting at a table' : 'You do not have enough coins for this table' });
      pushWallet(p.id, await balanceOf(p.id));
      return;
    }
    const ok = c.player === p && c.ws.readyState === WebSocket.OPEN && rooms.get(room.id) === room && room.rt.g.phase === 'waiting' && !c.room;
    const seat = ok ? seatNow(c, room, true) : -1;
    if (seat < 0) { pushWallet(p.id, await refundEscrow(p.id)); if (!ok) send(c, { t: 'error', message: 'That table is no longer available' }); return; }
    pushWallet(p.id, left);
    if (room.rt.g.settings.challenge) { void challengeBump(p.id).catch(() => undefined); }
    console.log(`seat timing: auth ${tAuth}ms, bet ${tBet}ms, total ${Date.now() - t0}ms`);   // timing only: no names or ids
  })().catch((e) => { console.error('seat', e); send(c, { t: 'error', message: 'Could not join the table. Try again.' }); }).finally(() => { c.seating = false; });
}

function leave(c: Client, notify = true) {
  const r = c.room;
  if (!r) return;
  c.unsub?.(); c.unsub = null;
  r.clients.delete(c);
  if (c.player) { if (inProgress(r)) { forfeit(c.player.id, r.id); forfeitBoards(r, c.player.id); } walletLeave(r, c.player.id); r.rt.removeHuman(c.player.id); }
  c.room = null;
  if (r.rt.humanCount() === 0) closeRoom(r);
  else if (r.rematch && !r.rematch.done) { const here = presentHumans(r); if (here.length >= 2 && here.every((h) => r.rematch!.votes.has(h.id))) finishRematch(r); else if (here.length < 2) { clearTimeout(r.rematch.timer); r.rematch = undefined; } }   // someone left the result screen: start if the rest already agreed
  if (notify) send(c, { t: 'left' });
}

function handle(c: Client, m: ClientMsg) {
  if (draining && (m.t === 'act' || m.t === 'chat' || m.t === 'gift' || m.t === 'remove' || m.t === 'fillBots')) return;
  switch (m.t) {
    case 'hello': {
      const prevId = c.player?.id;
      const p: PlayerHello = { id: String(m.player.id).slice(0, 64), name: String(m.player.name || 'Player').slice(0, 20), avatar: kingFor(m.player.name, m.player.avatar) ?? cleanAvatar(m.player.avatar), level: Number(m.player.level) || 1, chat: !!m.player.chat, stats: cleanStats(m.player.stats), founder: isFounder(String(m.player.id).slice(0, 64)) || undefined };
      if (isBanned(p.id)) { c.player = null; send(c, { t: 'banned', message: SUSPENDED_MESSAGE }); setTimeout(() => { try { c.ws.close(); } catch { /* already closed */ } }, 300); return; }
      c.player = p;
      c.verified = false;
      c.sig = typeof m.sig === 'string' && m.sig ? m.sig.slice(0, 200) : undefined;
      if (c.ip) noteIp(p.id, c.ip);   // owner-only record: which accounts share an address
      guestName(p.id).then((n) => { if (n && c.player === p) p.name = n; if (c.player === p) touch(p); });
      // friends need proof that this connection owns the account: its secret key (never shared with other players)
      const key = String(m.key ?? '').slice(0, 80);
      const auth = (async () => {
        const accountName = key ? await verifyKey(p.id, key) : null;
        if (!accountName || c.player !== p) return;
        p.name = accountName;
        await friends.registerPlayer(p.id, { name: p.name, avatar: p.avatar, level: p.level, coins: p.stats?.coins ?? 0 });
        if (c.player !== p) return;
        c.verified = true;
        void pushSocial(p.id);
        void presenceChanged(p.id);
      })().catch((e) => console.error('friends sign-in', e));
      c.auth = auth;
      if (prevId && prevId !== p.id) void presenceChanged(prevId); // this connection switched to another player
      void walletHello(c).catch((e) => console.error('wallet hello', e));
      return send(c, { t: 'welcome', online: onlineCounts(), wallet: walletOn(), typing: chatOpenWindow(), chatUntil: chatAccessUntil(c.player.id) });
    }
    case 'health': {
      const n = (v: unknown) => { const x = Math.round(Number(v)); return Number.isFinite(x) ? x : -1; };
      const cnt = (healthLogs.get(c) ?? 0) + 1; healthLogs.set(c, cnt);
      if (cnt <= 40) console.log(`client health: open ${n(m.up)} min, on ${String(m.screen).slice(0, 8)}, slowest click ${n(m.ev)}ms (${String(m.evName).slice(0, 12)}), page blocked ${n(m.lt)} times / ${n(m.ltMs)}ms, memory ${n(m.heap)}MB, page items ${n(m.dom)}`);
      return;
    }
    case 'perf': { const ms = Math.round(Number(m.ms)), j = Math.round(Number(m.waited)); if (ms >= 0 && ms < 120000) console.log(m.paint !== undefined ? `client timing: click to table drawn ${ms}ms (button to connect ${Math.round(Number(m.pre))}ms, connect to drawn ${Math.round(Number(m.paint))}ms)` : `client timing: connect to first table update ${ms}ms (joined after ${Number.isFinite(j) ? j : '?'}ms, connection already open: ${m.open ? 'yes' : 'no'})`); return; }
    case 'wallet': return void walletHello(c).catch((e) => console.error('wallet', e));
    case 'earn': case 'spend': {
      const p = c.player;
      if (!p || !walletOn() || walletClosing()) return;
      void (async () => {
        await c.auth;
        if (c.player !== p || !c.verified) return;
        await ensureWallet(p.id, await savedCoins(p.id).catch(() => null), p.stats?.coins ?? null);
        if (m.t === 'earn') {
          const r = await earn(p.id, String(m.kind), Number(m.amount), String(m.key ?? ''));
          if ('error' in r) { pushWallet(p.id, await balanceOf(p.id), r.error); console.log(`wallet: refused ${m.kind} ${Number(m.amount)} for ${p.id.slice(0, 8)}: ${r.error}`); }
          else pushWallet(p.id, r.coins);
        } else {
          const left = await spend(p.id, Number(m.amount));
          pushWallet(p.id, left ?? await balanceOf(p.id), left === null ? 'Not enough coins' : undefined);
        }
      })().catch((e) => console.error('wallet op', e));
      return;
    }
    case 'pollGet': case 'pollVote': {
      void (async () => {
        await c.auth;
        const id = c.verified ? c.player?.id : undefined;
        if (m.t === 'pollGet') return send(c, { t: 'poll', ...pollView(id) });
        if (!id) return send(c, { t: 'poll', ...pollView(id, 'Continue as a guest or sign in to vote.') });
        const now = Date.now();
        c.fops = c.fops.filter((t) => now - t < 60_000);
        if (c.fops.length >= 15) return;
        c.fops.push(now);
        send(c, { t: 'poll', ...pollVote(id, c.ip ?? '', String(m.option).slice(0, 40)) });
      })().catch((e) => console.error('poll', e));
      return;
    }
    case 'friendRequest': case 'friendRespond': case 'friendRemove': case 'friendCancel':
      void friendOp(c, m);
      return;
    case 'rematch': {
      const r = c.room, id = c.player?.id;
      if (!r || !id || r.rt.g.phase !== 'gameOver' || r.rematch?.done) return;
      if (!presentHumans(r).some((h) => h.id === id)) return;
      if (!r.rematch) r.rematch = { votes: new Set(), deadline: Date.now() + REMATCH_MS, timer: setTimeout(() => finishRematch(r), REMATCH_MS) };
      r.rematch.votes.add(id);
      const here = presentHumans(r);
      if (here.length >= 2 && here.every((h) => r.rematch!.votes.has(h.id))) return finishRematch(r);   // everyone said yes: start now
      return broadcastRematch(r);
    }
    case 'ping':
      return send(c, { t: 'pong' });
    case 'list':
      return send(c, { t: 'tables', tables: summaries(), online: onlineCounts() });
    case 'watch': {
      if (!c.player) return send(c, { t: 'error', message: 'Say hello first' });
      const r = rooms.get(String(m.tableId));
      // only public games that are under way; never a private table, never your own table
      if (!r || r.code || r.rt.g.phase === 'waiting' || r.rt.humanCount() === 0) return send(c, { t: 'error', message: 'That game is not available to watch' });
      if (c.room) return send(c, { t: 'error', message: 'Leave your table first' });
      stopWatching(c);
      r.watchers ??= new Set();
      if (r.watchers.size >= MAX_WATCHERS) return send(c, { t: 'error', message: 'Too many people are watching this game' });
      r.watchers.add(c);
      send(c, { t: 'watching', tableId: r.id, settings: r.rt.g.settings });
      // seat -1: the view has no hand and the other hands are never sent
      c.watching = { room: r, unsub: r.rt.subscribe(`watch:${c.player.id}:${r.watchers.size}:${Date.now()}`, -1, (snap) => send(c, { t: 'snap', snap })) };
      return;
    }
    case 'unwatch': return stopWatching(c, true);
    case 'quick': {
      const s = sanitize(m.settings);
      const match = [...rooms.values()].find((r) => !r.code && !r.rt.g.settings.challenge && r.rt.g.phase === 'waiting' && r.rt.g.seats.some((x) => !x) && !(c.player && browserConflict(r, c.player.id)) &&
        r.rt.g.settings.mode === s.mode && r.rt.g.settings.bet === s.bet && r.rt.g.settings.maxPoints === s.maxPoints && r.rt.g.settings.minPoints === s.minPoints);
      return seatClient(c, match ?? createRoom(s, c.player?.id ?? '', false));
    }
    case 'challengeBoard': { void boardRows().then((rows) => send(c, { t: 'challengeBoard', rows, endsAt: boardEndsAt() })).catch(() => undefined); return; }
    case 'challengeInfo': {
      const p = c.player; if (!p) return;
      void challengeUsed(p.id).then((n) => send(c, challengeInfoMsg(Math.max(0, CHALLENGE.perDay - n), hasEarned(p.id)))).catch(() => undefined);
      return;
    }
    case 'challenge': return startChallenge(c, m.bet);
    case 'join': {
      const r = rooms.get(m.tableId);
      if (!r || r.code) return send(c, { t: 'error', message: 'Table not found' });
      if (r.rt.g.settings.challenge) {
        const p = c.player; if (!p) return;
        void challengeGate(c, p, r.rt.g.settings.bet).then((why) => { if (why) send(c, { t: 'error', message: why }); else if (c.player === p && !c.room) seatClient(c, r); }).catch(() => send(c, { t: 'error', message: 'Could not join. Try again.' }));
        return;
      }
      return seatClient(c, r);
    }
    case 'createPrivate':
      if (!c.player) return;
      return seatClient(c, createRoom(sanitize({ ...m.settings, isPrivate: true }), c.player.id, true));
    case 'joinPrivate': {
      const r = [...rooms.values()].find((x) => x.code === String(m.code).toUpperCase().trim());
      if (!r) return send(c, { t: 'error', message: 'No table with that code' });
      return seatClient(c, r);
    }
    case 'remove': {
      // private tables: only the owner, and only before a game starts or after it ends (so nobody's game or bet is cut short)
      const r = c.room;
      if (!r || !c.player || r.hostId !== c.player.id || !r.rt.g.settings.isPrivate) return;
      const phase = r.rt.g.phase;
      if (phase !== 'waiting' && phase !== 'gameOver') return send(c, { t: 'error', message: 'You can remove a player before a game starts or after it ends.' });
      const target = r.rt.g.seats[Number(m.seat)];
      if (!target || target.bot || target.id === c.player.id) return;
      // only someone who has been reported at this table or whose chat the game turned off can be removed
      if (!isMuted(target.id) && !r.reported?.has(target.id)) return send(c, { t: 'error', message: `You can remove a player once they have been reported at this table or muted. Tap ${target.name}'s picture to report them first.` });
      (r.removed ??= new Set()).add(target.id);
      for (const x of [...r.clients]) if (x.player?.id === target.id) { send(x, { t: 'kicked', reason: 'The owner of the table removed you.' }); leave(x, false); }
      if (r.away?.has(target.id)) { clearTimeout(r.away.get(target.id)); r.away.delete(target.id); }
      if (r.rt.g.seats.some((s) => s?.id === target.id)) { r.rt.removeHuman(target.id); if (r.rt.humanCount() === 0) closeRoom(r); }
      return;
    }
    case 'fillBots':
      // private tables: only the host; public tables: anyone seated who doesn't want to wait
      if (c.room && c.player && (c.room.hostId === c.player.id || !c.room.rt.g.settings.isPrivate)) c.room.rt.fillWithBots(400);
      return;
    case 'act': {
      if (!c.room || !c.player) return;
      const seat = c.room.rt.g.seats.findIndex((s) => s?.id === c.player!.id);
      // players may only bid, play, look at their cards or press Continue; the table itself handles the rest
      if (!m.action || !['bid', 'play', 'reveal', 'ready'].includes(m.action.type)) return send(c, { t: 'error', message: 'Not allowed' });
      const err = c.room.rt.act(seat, m.action);
      if (err) send(c, { t: 'error', message: err });
      return;
    }
    case 'gchatOpen': {
      if (!c.player) return;
      c.gchat = true;
      send(c, { t: 'gchatLog', lines: gchatLog });
      return send(c, whoList());
    }
    case 'gchatClose': c.gchat = false; return;
    case 'gwho': {
      if (!c.player) return;
      return send(c, whoList());
    }
    case 'gchat': {
      if (!c.player) return;
      const pl = c.player;
      if (isMuted(pl.id)) return send(c, { t: 'error', message: mutedMessage(pl.id) });
      let said = String(m.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
      if (!said || said.startsWith('🎁:')) return;
      // same rules as table chat: quick phrases and emoji are free, typing needs a Chat Pass
      const allowed = isFreeChat(said) || hasChatPass(pl.id) || (!paymentsEnabled() && process.env.ALLOW_TEST_PURCHASES === '1' && !!pl.chat);
      if (!allowed) return send(c, { t: 'error', message: 'Get a Chat Pass to type your own messages — quick phrases and emoji are free' });
      const now = Date.now();
      if (!isFreeChat(said)) {
        const g = guardTyped(c, said, now);
        if (!g.ok) {
          if (g.spam && strike(pl.id, pl.name, said, 'spam')) return send(c, { t: 'error', message: mutedMessage(pl.id) });
          return send(c, { t: 'error', message: g.error });
        }
        said = g.text;
      }
      c.chats = c.chats.filter((t) => now - t < 10_000);
      c.gchatAt = (c.gchatAt ?? []).filter((t) => now - t < 30_000);
      if (c.chats.length >= 6 || c.gchatAt.length >= 8 || (c.gchatAt.length && now - c.gchatAt[c.gchatAt.length - 1] < (chatOpenUntil() ? 3000 : 1500))) return send(c, { t: 'error', message: 'Slow down a little — too many messages at once' });
      c.chats.push(now); c.gchatAt.push(now);
      if (!isFreeChat(said)) {
        const f = cleanChat(said);
        logChat({ id: pl.id, name: pl.name, where: 'lobby', text: said, hid: f.flagged || undefined });
        if (f.flagged) {
          said = f.text;
          if (strike(pl.id, pl.name, String(m.text))) return send(c, { t: 'error', message: mutedMessage(pl.id) });
          send(c, { t: 'error', message: `Warning ${strikeCount(pl.id)} of 2: please keep the chat friendly. Foul language is hidden, and the next time turns your chat off for a while.` });
        }
      }
      const line: GlobalChatLine = { id: ++gchatSeq, at: now, pid: pl.id, name: pl.name, avatar: pl.avatar, text: said };
      gchatLog.push(line); if (gchatLog.length > 60) gchatLog.shift();
      for (const o of clients) if (o.gchat && o.player && !isBanned(o.player.id)) send(o, { t: 'gchatLine', line });
      return;
    }
    case 'chat': {
      if (!c.room || !c.player) return;
      if (isMuted(c.player.id)) return send(c, { t: 'error', message: mutedMessage(c.player.id) });
      const isGift = String(m.text).startsWith('🎁:');
      // quick phrases and emoji are free; typed messages need a paid Chat Pass or VIP, checked against the server's purchase records
      const allowed = isGift || isFreeChat(String(m.text)) || hasChatPass(c.player.id) || (!paymentsEnabled() && process.env.ALLOW_TEST_PURCHASES === '1' && !!c.player.chat);
      if (!allowed) return send(c, { t: 'error', message: 'Get a Chat Pass to type your own messages — quick phrases and emoji are free' });
      // a simple limit stops flooding the table
      if (!isGift) {
        const now = Date.now();
        c.chats = c.chats.filter((t) => now - t < 10_000);
        if (c.chats.length >= 6) return send(c, { t: 'error', message: 'Slow down a little — too many messages at once' });
        c.chats.push(now);
      }
    }
      let said = String(m.text);
      if (!said.startsWith('🎁:') && !isFreeChat(said)) {
        const g = guardTyped(c, said.replace(/\s+/g, ' ').trim(), Date.now());
        if (!g.ok) {
          if (g.spam && strike(c.player.id, c.player.name, said, 'spam')) return send(c, { t: 'error', message: mutedMessage(c.player.id) });
          return send(c, { t: 'error', message: g.error });
        }
        said = g.text;
        const f = cleanChat(said);
        logChat({ id: c.player.id, name: c.player.name, where: `table ${c.room.code ?? c.room.id}`, text: said, hid: f.flagged || undefined });
        if (f.flagged) {
          said = f.text;
          if (strike(c.player.id, c.player.name, String(m.text))) return send(c, { t: 'error', message: mutedMessage(c.player.id) });
          send(c, { t: 'error', message: `Warning ${strikeCount(c.player.id)} of 2: please keep the chat friendly. Foul language is hidden, and the next time turns your chat off for a while.` });
        }
      }
      return c.room.rt.say(c.room.rt.g.seats.findIndex((s) => s?.id === c.player!.id), said);
    case 'gift': {
      if (!c.room || !c.player) return;
      const now = Date.now();
      c.gifts = c.gifts.filter((t) => now - t < 60_000);
      if (c.gifts.length >= 20) return send(c, { t: 'error', message: 'Slow down a little — too many gifts at once' });
      c.gifts.push(now);
      const from = c.room.rt.g.seats.findIndex((s) => s?.id === c.player!.id);
      if (from < 0) return;
      const send_ = () => { if (c.room) c.room.rt.gift(from, m.to === 'all' ? 'all' : Number(m.to), String(m.gift).slice(0, 30)); };
      if (!walletOn()) { send_(); return; }
      // server-side coins: the gift is paid for first (the price comes from the app, and only ever hurts the buyer)
      const cost = Math.round(Number(m.cost));
      if (!(cost >= 1)) return;
      const me = c.player;
      void (async () => { const left = await spend(me.id, cost); if (left === null) { pushWallet(me.id, await balanceOf(me.id), 'Not enough coins for that gift'); return; } pushWallet(me.id, left); send_(); })().catch((e) => console.error('gift', e));
      return;
    }
    case 'leave':
      return leave(c);
    case 'rejoin':
      return rejoin(c, m.tableId);
  }
}

/** Profile-card numbers a player shares with the table (bounded so nobody can send junk). */
function cleanStats(v: unknown): PublicStats | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const n = (x: unknown, max = 1e12) => Math.max(0, Math.min(max, Math.floor(Number(x) || 0)));
  const rings: Record<string, number> = {};
  if (o.rings && typeof o.rings === 'object') for (const c of CITIES) { const r = n((o.rings as Record<string, unknown>)[c], 1e6); if (r) rings[c] = r; }
  const played = n(o.played, 1e7);
  return { coins: n(o.coins), played, won: Math.min(played, n(o.won, 1e7)), last5: String(o.last5 ?? '').replace(/[^WL]/g, '').slice(-5),
    nil: n(o.nil, 1e7), nilMade: n(o.nilMade, 1e7), blind: n(o.blind, 1e7), blindMade: n(o.blindMade, 1e7), rings };
}

/** One private moving avatar, only for the owner's own account name (nobody else can send this key: cleanAvatar turns it into the default). */
/** The moving king is TheGreatestSpader's to wear, but it is a choice: only kept when the client says so, so they can pick another picture any time. */
function kingFor(name: unknown, avatar: unknown) {
  const n = String(name ?? '').trim();
  if (/^thegreatestspader$/i.test(n) && avatar === 'k:king') return 'k:king';
  if (/^queen$/i.test(n) && avatar === 'k:queen') return 'k:queen';   // her own private portrait: only the account named Queen
  return null;
}
/** Only built-in avatar keys or uploaded photo ids are passed on to other players. */
function cleanAvatar(v: unknown) { const s = String(v ?? ''); return /^(a\d{1,2}|p\d{1,2}|u:[a-f0-9]{24}|c:[0-9a-z]{8})$/.test(s) ? s : 'a1'; }

// ---- profile photos ----
const photoCache = new Map<string, Buffer>();
const photoTries = new Map<string, { n: number; t: number }>();
async function photoApi(req: import('http').IncomingMessage, res: import('http').ServerResponse, url: URL) {
  try {
    if (req.method === 'POST' && url.pathname === '/api/photo') {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const t = photoTries.get(ip); const now = Date.now();
      if (t && now - t.t < 3_600_000 && t.n >= 10) return json(res, 429, { error: 'Too many uploads — try again later.' });
      photoTries.set(ip, t && now - t.t < 3_600_000 ? { n: t.n + 1, t: t.t } : { n: 1, t: now });
      const b = JSON.parse(await readBody(req, 60_000));
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.data || ''));
      if (!m) return json(res, 400, { error: 'Please choose a picture file.' });
      const buf = Buffer.from(m[1], 'base64');
      if (buf.length > 40_000 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return json(res, 400, { error: 'That picture could not be used.' });
      const id = createHash('sha256').update(buf).digest('hex').slice(0, 24);
      if (!photoCache.has(id)) { await putRecord(`photo-${id}`, m[1]); photoCache.set(id, buf); }
      return json(res, 200, { id });
    }
    const g = /^\/api\/photo\/([a-f0-9]{24})$/.exec(url.pathname);
    if (req.method === 'GET' && g) {
      let buf = photoCache.get(g[1]);
      if (!buf) { const b64 = await getRecord<string>(`photo-${g[1]}`); if (b64) { buf = Buffer.from(b64, 'base64'); if (photoCache.size > 800) photoCache.delete(photoCache.keys().next().value as string); photoCache.set(g[1], buf); } }
      if (!buf) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': buf.length, 'cache-control': 'public, max-age=31536000, immutable', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' });
      return res.end(buf);
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) { console.error('photo', e); return json(res, 500, { error: 'Upload failed — please try again.' }); }
}

// ---- static hosting of the built app (optional, for one-box deployment) ----
const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.txt': 'text/plain', '.xml': 'application/xml', '.woff': 'font/woff', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
// ---- leaderboard API ----
const lastReport = new Map<string, number>();
/** A random cookie that tells browsers apart, so a suspended player can't simply start a new guest account. */
function deviceOf(req: import('http').IncomingMessage, res: import('http').ServerResponse): string {
  const have = /(?:^|;\s*)sh_dev=([a-f0-9]{32})/.exec(String(req.headers.cookie || ''))?.[1];
  if (have) return have;
  const dev = randomBytes(16).toString('hex');
  res.setHeader('Set-Cookie', `sh_dev=${dev}; Max-Age=63072000; Path=/; HttpOnly; SameSite=Lax; Secure`);
  return dev;
}
function json(res: import('http').ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST, PUT, OPTIONS', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
function api(req: import('http').IncomingMessage, res: import('http').ServerResponse) {
  const url = new URL(req.url || '/', 'http://x');
  if (req.method === 'OPTIONS') return json(res, 204, null);
  if (req.method === 'GET' && url.pathname === '/api/unsub') return void unsubApi(res, url).catch(() => { try { res.writeHead(500); res.end(); } catch { /* ignore */ } });
  if (url.pathname.startsWith('/api/admin')) return void adminApi(req, res, url, String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), (id) => { for (const c of [...clients]) if (c.player?.id === id) { leave(c, false); send(c, { t: 'banned', message: SUSPENDED_MESSAGE }); setTimeout(() => { try { c.ws.close(); } catch { /* closed */ } }, 300); } }, () => { for (const c of clients) { send(c, { t: 'welcome', online: onlineCounts(), wallet: walletOn() }); void walletHello(c).catch(() => {}); } }, () => { gchatLog.length = 0; for (const o of clients) if (o.gchat) send(o, { t: 'gchatLog', lines: [] }); }).catch(() => { try { res.writeHead(500); res.end(); } catch { /* ignore */ } });
  if (req.method === 'POST' && url.pathname === '/api/report-player') return void reportPlayerApi(req, res);
  if (url.pathname === '/api/track') return void trackApi(req, res, String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim());
  if (url.pathname.startsWith('/api/guest')) return guestApi(req, res, url);
  if (url.pathname.startsWith('/api/photo')) return photoApi(req, res, url);
  if (url.pathname.startsWith('/api/auth')) return authApi(req, res, url);
  if (url.pathname.startsWith('/api/referral')) return referralApi(req, res, url);
  if (req.method === 'GET' && url.pathname === '/api/founder') return json(res, 200, founderInfo());
  if (req.method === 'GET' && url.pathname === '/api/payments') return json(res, 200, { enabled: paymentsEnabled(), provider: paymentProvider() });
  if (req.method === 'GET' && url.pathname === '/api/purchases') {
    const id = String(url.searchParams.get('id') || '').slice(0, 64);
    const out = claim(id) as { grants: { productId: string; session: string }[] };
    // server-side coins: a coin pack is added to the wallet here (with the VIP bonus), so the device is only told about the other items
    const packs = walletOn() ? out.grants.filter((g) => productById(g.productId)?.kind === 'coins') : [];
    if (!packs.length) return json(res, 200, out);
    const vip = isVip(id);
    const total = packs.reduce((t, g) => { const c = productById(g.productId)?.coins ?? 0; return t + c + (vip ? Math.round(c * 0.2) : 0); }, 0);
    addCoins(id, total).then((coins) => { pushWallet(id, coins); json(res, 200, { ...out, grants: out.grants.filter((g) => !packs.includes(g)), credited: total }); })
      .catch((e) => { console.error(`wallet: could not add ${total} purchased coins to ${id} — add them by hand`, e); json(res, 500, { error: 'try again' }); });
    return;
  }
  if (req.method === 'POST' && (url.pathname === '/api/checkout' || url.pathname === '/api/stripe-webhook' || url.pathname === '/api/paypal/capture' || url.pathname === '/api/stripe/confirm')) {
    let raw = '';
    req.on('data', (d) => { raw += d; if (raw.length > 200_000) req.destroy(); });
    req.on('end', async () => {
      if (url.pathname === '/api/stripe-webhook') { const code = handleWebhook(raw, req.headers['stripe-signature'] as string | undefined); return json(res, code, { received: code === 200 }); }
      if (!paymentsEnabled()) return json(res, 503, { error: 'Payments are not set up yet' });
      if (url.pathname === '/api/stripe/confirm') {
        try { const r = await stripeConfirm(String(JSON.parse(raw).sessionId || '')); return json(res, r.ok ? 200 : 400, r); }
        catch (e) { console.warn('stripe confirm', (e as Error).message); return json(res, 502, { ok: false, error: 'Stripe is unavailable right now' }); }
      }
      if (url.pathname === '/api/paypal/capture') {
        try { const r = await paypalCapture(String(JSON.parse(raw).orderId || '')); return json(res, r.ok ? 200 : 400, r); }
        catch (e) { console.warn('paypal capture', (e as Error).message); return json(res, 502, { ok: false, error: 'PayPal is unavailable right now' }); }
      }
      try {
        const b = JSON.parse(raw);
        const checkoutUrl = await createCheckout(String(b.productId), String(b.playerId).slice(0, 64), String(b.returnUrl || ''));
        return json(res, 200, { url: checkoutUrl });
      } catch (e) { return json(res, 400, { error: (e as Error).message }); }
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/leaderboard') return json(res, 200, board(url.searchParams.get('id') || undefined));
  if (req.method === 'POST' && url.pathname === '/api/report') {
    // results of practice games played against bots in the browser: accepted but NOT counted on the boards (online games are credited by the server itself)
    let raw = '';
    req.on('data', (d) => { raw += d; if (raw.length > 2000) req.destroy(); });
    req.on('end', () => {
      try {
        const b = JSON.parse(raw);
        const id = String(b.id || '').slice(0, 64);
        const bet = Number(b.bet), prize = Number(b.prize);
        const lost = b.lost === true;
        const mode: Mode = b.mode === 'solo' ? 'solo' : 'partners';
        const max = prizeFor({ mode, bet }) * 1.1 + 1;
        const now = Date.now();
        if (!id || !(bet >= 100 && bet <= 2_000_000) || (!lost && !(prize > 0 && prize <= max))) return json(res, 400, { error: 'invalid result' });
        if (!lost && now - (lastReport.get(id) ?? 0) < 30_000) return json(res, 429, { error: 'too many reports' });   // wins are throttled; a loss or forfeit is always recorded
        if (!lost) lastReport.set(id, now);
        // Practice games against computer players are played and reported by the player's own browser, so the server cannot check them.
        // They no longer count on the weekly or all-time boards (only games run by the server do). The report is still noted for the owner's review list.
        if (!lost && !isBanned(id)) noteWin(id, 'bot', prize);
        return json(res, 200, { ok: true });
      } catch { return json(res, 400, { error: 'bad json' }); }
    });
    return;
  }
  return json(res, 404, { error: 'not found' });
}

// ---- invite friends ----
async function referralApi(req: import('http').IncomingMessage, res: import('http').ServerResponse, url: URL) {
  try {
    if (req.method !== 'POST') return json(res, 404, { error: 'not found' });
    const b = JSON.parse((await readBody(req, 2000)) || '{}');
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (url.pathname === '/api/referral/info') { const r = await referralInfo(b.id, b.key); return r ? json(res, 200, r) : json(res, 403, { error: 'Sign in again' }); }
    if (url.pathname === '/api/referral/redeem') return json(res, 200, await redeemInvite(b.id, b.key, b.code, ip));
    if (url.pathname === '/api/referral/collect') {
      const r = await collectReferralCoins(b.id, b.key);
      if (!r) return json(res, 403, { error: 'Sign in again' });
      // server-side coins: invite rewards and owner gifts go straight into the wallet
      const sum = (r.coins ?? 0) + (r.gift ?? 0);
      if (walletOn() && sum > 0) {
        try { pushWallet(String(b.id), await addCoins(String(b.id), sum)); } catch (e) { console.error(`wallet: could not add ${sum} reward coins to ${b.id} — add them by hand`, e); return json(res, 500, { error: 'try again' }); }
        return json(res, 200, { ...r, credited: true });
      }
      return json(res, 200, r);
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) { console.error('referral', e); return json(res, 500, { error: 'Invites are unavailable right now.' }); }
}

// ---- sign-in: email, Google, Facebook ----
const authTries = new Map<string, { n: number; t: number }>();
async function authApi(req: import('http').IncomingMessage, res: import('http').ServerResponse, url: URL) {
  try {
    if (req.method === 'GET' && url.pathname === '/api/auth/config') return json(res, 200, authConfig());
    if (req.method !== 'POST') return json(res, 404, { error: 'not found' });
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const now = Date.now(), t = authTries.get(ip);
    if (t && now - t.t < 10 * 60_000 && t.n >= 20) return json(res, 429, { error: 'Too many attempts. Wait a few minutes and try again.' });
    authTries.set(ip, t && now - t.t < 10 * 60_000 ? { n: t.n + 1, t: t.t } : { n: 1, t: now });
    const b = JSON.parse((await readBody(req, 8000)) || '{}');
    const routes: Record<string, (b: Record<string, unknown>) => Promise<unknown>> = {
      '/api/auth/signup': signUp, '/api/auth/login': signIn, '/api/auth/password': changePassword, '/api/auth/forgot': forgotPassword, '/api/auth/reset': resetPassword,
      '/api/auth/google': googleSignIn, '/api/auth/facebook': facebookSignIn,
    };
    const fn = routes[url.pathname];
    if (!fn) return json(res, 404, { error: 'not found' });
    const dev = deviceOf(req, res);
    const making = url.pathname === '/api/auth/signup';
    if (making && isDeviceBanned(dev)) return json(res, 403, { error: SUSPENDED_MESSAGE });
    const out = await fn(b) as { id?: string; createdAt?: number } | null;
    const social = url.pathname === '/api/auth/google' || url.pathname === '/api/auth/facebook';
    if (social && out?.id && isDeviceBanned(dev) && (out.createdAt ?? 0) > Date.now() - 120_000) return json(res, 403, { error: SUSPENDED_MESSAGE });   // a brand-new account from a suspended browser
    if (out?.id) noteDevice(out.id, dev);
    return json(res, 200, out);
  } catch (e) {
    if (e instanceof AuthError) return json(res, e.status, { error: e.message });
    console.error('auth', e);
    return json(res, 500, { error: 'Sign-in is unavailable right now. Please try again.' });
  }
}

// ---- guest accounts ----
const restoreTries = new Map<string, { n: number; t: number }>();
const nameTries = new Map<string, number[]>();    // "is this name free?" checks per account
const nameChanges = new Map<string, number[]>();  // actual name changes per account
function readBody(req: import('http').IncomingMessage, max = 40_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (d) => { raw += d; if (raw.length > max) { req.destroy(); reject(new Error('too large')); } });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}
async function reportPlayerApi(req: import('http').IncomingMessage, res: import('http').ServerResponse) {
  try {
    const b = JSON.parse((await readBody(req, 3000)) || '{}');
    const id = String(b.id || '').slice(0, 64), key = String(b.key || '').slice(0, 80), target = String(b.target || '').slice(0, 64);
    const me = id && key ? await verifyKey(id, key) : null;
    if (!me) return json(res, 403, { error: 'Sign in again to send a report.' });
    if (!target || target === id) return json(res, 400, { error: 'Pick another player.' });
    const t = await getRecord<{ name?: string }>(`acct-${target.replace(/[^a-zA-Z0-9_-]/g, '')}`);
    if (!t) return json(res, 404, { error: 'That player was not found.' });
    const err = addReport({ byId: id, byName: me, targetId: target, targetName: String(t.name || 'Player'), reason: String(b.reason || 'Other'), note: String(b.note || '') });
    if (!err && mailConfigured()) {
      const esc = (x: string) => String(x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string));
      const reason = String(b.reason || 'Other').slice(0, 60), note = String(b.note || '').slice(0, 300), tname = String(t.name || 'Player');
      const text = `${me} reported ${tname}\nReason: ${reason}\nNote: ${note || '(none)'}\nReported player id: ${target}\n\nReview it in the admin tools (Reports).`;
      void sendMail(process.env.REPORT_EMAIL || 'spades@sedigitaltransformation.com', `Spade Haven report: ${tname} (${reason})`, text,
        `<p><b>${esc(me)}</b> reported <b>${esc(tname)}</b></p><p>Reason: ${esc(reason)}<br>Note: ${esc(note) || '(none)'}<br>Reported player id: ${esc(target)}</p><p>Review it in the admin tools (Reports).</p>`).catch(() => {});
    }
    if (!err) for (const x of clients) if (x.player?.id === id && x.room?.rt.g.seats.some((q) => q?.id === target)) (x.room.reported ??= new Set()).add(target);   // reported by someone at the same table: its owner may now remove them
    return err ? json(res, 429, { error: err }) : json(res, 200, { ok: true });
  } catch (e) { console.error('report player', e); return json(res, 500, { error: 'Could not send the report right now.' }); }
}
async function guestApi(req: import('http').IncomingMessage, res: import('http').ServerResponse, url: URL) {
  try {
    if (req.method === 'POST' && url.pathname === '/api/guest') {
      const b = JSON.parse((await readBody(req)) || '{}');
      const dev = deviceOf(req, res);
      if (isDeviceBanned(dev)) return json(res, 403, { error: SUSPENDED_MESSAGE, suspended: true });
      const adopt = b.adoptId ? { id: String(b.adoptId).slice(0, 64), name: String(b.name || '') } : undefined;
      const a = await createGuest(adopt);
      if (a) noteDevice(a.id, dev);
      return a ? json(res, 200, a) : json(res, 409, { error: 'This player is already registered' });
    }
    if (req.method === 'GET' && url.pathname === '/api/guest') {
      if (isBanned(String(url.searchParams.get('id') || ''))) return json(res, 403, { error: SUSPENDED_MESSAGE, suspended: true });
      const a = await loadAccount(String(url.searchParams.get('id') || ''), String(url.searchParams.get('key') || ''));
      if (a) noteDevice(a.id, deviceOf(req, res));
      return a ? json(res, 200, a) : json(res, 404, { error: 'Guest account not found' });
    }
    if (req.method === 'PUT' && url.pathname === '/api/guest') {
      const b = JSON.parse(await readBody(req));
      if (isBanned(String(b.id || ''))) return json(res, 403, { error: SUSPENDED_MESSAGE, suspended: true });
      const r = await saveProgress(String(b.id), String(b.key), b.profile || {}, Number(b.updatedAt) || 0);
      return json(res, r.status, r.ok ? { ok: true } : { error: r.status === 409 ? 'newer progress on server' : 'not allowed', account: 'account' in r ? r.account : undefined });
    }
    // choose or change the player's name: { id, key, name, check? } (check = only say whether it is free)
    if (req.method === 'POST' && url.pathname === '/api/guest/name') {
      const b = JSON.parse((await readBody(req, 2000)) || '{}');
      const id = String(b.id || '').slice(0, 64), key = String(b.key || '').slice(0, 80), now = Date.now();
      const log = (nameTries.get(id) ?? []).filter((t) => now - t < 3_600_000);
      const lastMinute = log.filter((t) => now - t < 60_000).length;
      if (lastMinute >= 40) return json(res, 429, { ok: false, message: 'Too many tries — wait a minute.' });
      if (!b.check) {
        const changes = (nameChanges.get(id) ?? []).filter((t) => now - t < 3_600_000);
        if (changes.length >= 10) return json(res, 429, { ok: false, message: 'You have changed your name a lot just now. Try again later.' });
        const r = await renameAccount(id, key, b.name);
        if (!r.ok) return json(res, r.status, { ok: false, message: r.message });
        nameChanges.set(id, [...changes, now]);
        touch({ id, name: r.name, avatar: r.avatar }); // ranked players show the new name on the leaderboard straight away
        return json(res, 200, { ok: true, name: r.name });
      }
      nameTries.set(id, [...log, now]);
      return json(res, 200, await checkName(id, key, b.name));
    }
    // a player deleting their own account: { id, key, confirm: 'DELETE' }
    if (req.method === 'POST' && url.pathname === '/api/guest/delete') {
      const b = JSON.parse((await readBody(req, 2000)) || '{}');
      if (String(b.confirm) !== 'DELETE') return json(res, 400, { ok: false, message: 'Type DELETE to confirm.' });
      const id = String(b.id || '').slice(0, 64);
      const r = await deleteAccount(id, String(b.key || '').slice(0, 80));
      if (!r.ok) return json(res, r.status, { ok: false, message: r.message });
      for (const c of [...clients]) if (c.player?.id === id) { leave(c, false); try { c.ws.close(); } catch { /* closed */ } }
      if (r.photo) { photoCache.delete(r.photo); await deleteRecord(`photo-${r.photo}`); }
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/guest/restore') {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
      const t = restoreTries.get(ip);
      const now = Date.now();
      if (t && now - t.t < 60_000 && t.n >= 10) return json(res, 429, { error: 'Too many tries. Wait a minute and try again.' });
      restoreTries.set(ip, t && now - t.t < 60_000 ? { n: t.n + 1, t: t.t } : { n: 1, t: now });
      const b = JSON.parse(await readBody(req));
      const a = await restoreByCode(String(b.code || ''));
      if (a && isBanned(a.id)) return json(res, 403, { error: SUSPENDED_MESSAGE, suspended: true });
      return a ? json(res, 200, a) : json(res, 404, { error: 'No guest account with that code' });
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('guest api', e);
    return json(res, 500, { error: 'Guest accounts are unavailable right now' });
  }
}

const http = createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
  // Old address: send everyone to the new one (set REDIRECT_TO on the old service)
  const REDIRECT_TO = (process.env.REDIRECT_TO || '').replace(/\/+$/, '');
  if (REDIRECT_TO) { res.writeHead(301, { location: REDIRECT_TO + (req.url || '/'), 'cache-control': 'no-store' }); return res.end(); }
  if (req.url?.startsWith('/api/')) return api(req, res);
  if (!existsSync(DIST)) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('Spade Haven server running. Build the client (npm run build) to serve it here.'); }
  let urlPath = '/';
  try { urlPath = decodeURIComponent((req.url || '/').split('?')[0]); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('Bad request'); }   // a malformed address (a stray %) used to crash the whole server
  // Google Play app (Trusted Web Activity) ↔ website link. Set ANDROID_PACKAGE and ANDROID_CERT_SHA256 (comma-separated if several) in Render.
  if (urlPath === '/.well-known/assetlinks.json' && process.env.ANDROID_PACKAGE && process.env.ANDROID_CERT_SHA256) {
    const fingerprints = process.env.ANDROID_CERT_SHA256.split(',').map((f) => f.trim().toUpperCase()).filter(Boolean);
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=300' });
    return res.end(JSON.stringify([{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: process.env.ANDROID_PACKAGE.trim(), sha256_cert_fingerprints: fingerprints } }]));
  }
  let file = normalize(join(DIST, urlPath));
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  const type = urlPath === '/.well-known/windows-app-web-link' ? 'application/json' : MIME[extname(file)] || 'application/octet-stream';
  const headers: Record<string, string> = { 'content-type': type, 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin' };
  // ?download → save as the original file (e.g. store artwork as .png, not converted by the browser)
  if (/[?&]download\b/.test(req.url || '') && urlPath.startsWith('/brand/')) headers['content-disposition'] = `attachment; filename="${urlPath.split('/').pop()}"`;
  // Video is streamed in pieces (browsers, iPhones especially, ask for byte ranges), not read whole into memory.
  if (extname(file) === '.mp4') {
    const size = statSync(file).size;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    headers['accept-ranges'] = 'bytes';
    headers['cache-control'] = 'public, max-age=86400';
    if (m && (m[1] || m[2])) {
      let start = m[1] ? parseInt(m[1], 10) : size - parseInt(m[2], 10);
      let end = m[1] && m[2] ? parseInt(m[2], 10) : size - 1;
      start = Math.max(0, start); end = Math.min(size - 1, end);
      if (start > end) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) });
      return void createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'content-length': String(size) });
    return void createReadStream(file).pipe(res);
  }
  res.writeHead(200, headers);
  res.end(readFileSync(file));
});

const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: 128 * 1024 });   // game messages are tiny; the default allows 100 MB
wss.on('connection', (ws, req) => {
  const c: Client = { since: Date.now(), ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), ws, player: null, room: null, unsub: null, verified: false, auth: null, fops: [], gifts: [], chats: [] };
  clients.add(c);
  let burstAt = Date.now(), burst = 0;
  ws.on('message', (raw) => {
    // a normal player sends a handful of messages a second: ignore floods, and hang up on extreme ones
    const now = Date.now(); if (now - burstAt > 5000) { burstAt = now; burst = 0; }
    if (++burst > 400) { ws.terminate(); return; }
    if (burst > 120) return;
    try { handle(c, JSON.parse(String(raw))); } catch (e) { send(c, { t: 'error', message: 'Bad message' }); }
  });
  ws.on('close', () => {
    stopWatching(c); dropped(c); clients.delete(c);
    if (c.verified && c.player) void presenceChanged(c.player.id); // friends see them go offline
  });
});

// One stray error must not take every table down with it: log it and carry on.
process.on('uncaughtException', (e) => { console.error('uncaught exception', e); });
process.on('unhandledRejection', (e) => { console.error('unhandled rejection', e); });

// Render stops the old server when a new version goes live: warn everyone first.
process.on('SIGTERM', () => { void shutdown(); });
async function shutdown() {
  // 1) save the games in progress so the new server can carry them on (if that fails, they end the old way and the bets go back)
  draining = true;
  let kept = new Set<string>(), saved = false;
  try { kept = await Promise.race([saveHandoff(), new Promise<Set<string>>((_, rej) => setTimeout(() => rej(new Error('handoff save timed out')), 4000))]); saved = kept.size > 0 || [...rooms.values()].some((r) => inProgress(r)); } catch (e) { console.error('handoff save failed; games end', e); kept = new Set(); draining = false; }
  const carried = (r: Room | null) => !!r && saved && inProgress(r);
  for (const c of clients) send(c, { t: 'notice', message: carried(c.room) ? 'The game server is updating. Hold on a moment, your game carries on.' : c.room && c.room.rt.g.phase !== 'waiting' ? 'The game server is restarting for an update. This game will end and your bet will be refunded.' : 'The game server is restarting for an update — back in a moment.' });
  if (saved) for (const r of rooms.values()) if (inProgress(r)) r.rt.destroy();   // nothing moves on this server any more
  // 2) server-side coins: bets of games that move on stay held; every other held bet goes back
  const refunds = refundAllMine(kept).then((ids) => ids.forEach((id) => void balanceOf(id).then((n) => pushWallet(id, n)).catch(() => {}))).catch(() => {});
  setTimeout(() => { void Promise.race([refunds, new Promise((r) => setTimeout(r, 4000))]).then(() => process.exit(0)); }, 1500);
}

Promise.all([initLeaderboard(), initPayments(), initReferrals(), initPoll(), initModeration(), initChatLog(), initAudit(), initWallet()]).then(() => {
  http.listen(PORT, () => console.log(`Spade Haven server on http://localhost:${PORT} (ws path /ws) · storage: ${storageKind}`));
  startHandoffWatch();
  setTimeout(warmV6, 10_000);   // unpack the IPv6 place table in the background so the admin page has states right away
});

// Render's free plan sleeps after 15 idle minutes; with KEEP_AWAKE=1 the server visits itself every 10 minutes.
const SELF_URL = process.env.RENDER_EXTERNAL_URL;
if (process.env.KEEP_AWAKE === '1' && SELF_URL) {
  setInterval(() => { fetch(`${SELF_URL}/health`).catch(() => {}); }, 10 * 60_000);
  console.log(`keep-awake on: pinging ${SELF_URL}/health every 10 minutes`);
}
