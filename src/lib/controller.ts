// A table controller hides whether the game runs locally (vs bots) or on the server.
import type { Action, TableSettings } from '../../shared/engine';
import { TableRuntime, Snapshot } from '../../shared/runtime';
import { net } from './net';
import { profile, levelFromXp, publicStats } from './profile';

export interface CtlView {
  snap: Snapshot | null;
  code: string | null;
  host: boolean;
  online: boolean;
  error: string | null;
  settings: TableSettings;
  kicked: string | null;          // set when removed from the table for inactivity
  conn: 'ok' | 'lost' | 'gone';   // online tables: connection to the server
  rematch?: { votes: number[]; humans: number[]; deadline: number; to?: string; cancelled?: boolean };   // game over: who has said yes to playing again, and the new table's code once everyone has
  watching?: boolean;             // looking at somebody else's game: no seat, no cards, nothing is charged
  wallet?: boolean;               // online: the server holds your bet at this table and pays the prize (no coins are changed on this device)
  forfeited?: boolean;            // with conn 'gone': you were out of the game for too long (or left), so the bet is lost
}

export interface TableController {
  subscribe(f: (v: CtlView) => void): () => void;
  act(a: Action): void;
  chat(text: string): void;
  /** Buy a gift for one seat, or `'all'` for a round for the whole table. */
  gift(to: number | 'all', giftId: string, cost?: number): void;
  fillBots(): void;
  /** Private table owner: remove another person from the table (before a game starts or after it ends). */
  remove(seat: number): void;
  /** Game over: say yes to playing the same people again (online tables with 2+ real players). */
  rematch(): void;
  leave(): void;
}

export const TURN_MS = 12000;   // time to play a card before the game does it for you
export const BID_MS = 15000;    // time to bid
export const MAX_MISSED = 3;     // missed turns in one game before you're removed

function me() {
  const p = profile.get();
  return { id: p.id, name: p.name || 'Guest', avatar: p.avatar, level: levelFromXp(p.xp), stats: publicStats(p) };
}

/** Timing only: when Play Now was pressed and when the table first drew (to find where a delay is). */
export const clickMark = { click: 0, ctl: 0, sent: false };

export class LocalController implements TableController {
  rt: TableRuntime;
  private view: CtlView;
  private subs = new Set<(v: CtlView) => void>();
  private seat = 0;
  constructor(settings: TableSettings, opts: { code?: string } = {}) {
    this.view = { snap: null, code: opts.code ?? null, host: true, online: false, error: null, settings, kicked: null, conn: 'ok' };
    this.rt = new TableRuntime(settings, {
      hostId: me().id, fillBotsAfterMs: null, turnTimeoutMs: TURN_MS, bidTimeoutMs: BID_MS, maxMissedTurns: MAX_MISSED, botSpeed: profile.get().settings.fast ? 0.55 : 1,
      onInactive: () => { this.view = { ...this.view, kicked: `You missed ${MAX_MISSED} turns this game, so you were disconnected from the table.` }; this.subs.forEach((f) => f(this.view)); },
    });
    this.seat = this.rt.addHuman(me(), 0);
    this.rt.subscribe('me', this.seat, (snap) => { this.view = { ...this.view, snap }; this.subs.forEach((f) => f(this.view)); });
    setTimeout(() => this.rt.fillWithBots(settings.isPrivate ? 500 : 900), 700);
  }
  subscribe(f: (v: CtlView) => void) { this.subs.add(f); f(this.view); return () => { this.subs.delete(f); }; }
  act(a: Action) {
    const err = this.rt.act(this.seat, a);
    if (err) { this.view = { ...this.view, error: err }; this.subs.forEach((f) => f(this.view)); }
  }
  chat(text: string) { this.rt.say(this.seat, text); }
  gift(to: number | 'all', giftId: string) { this.rt.gift(this.seat, to, giftId); }
  fillBots() { this.rt.fillWithBots(300); }
  remove(_seat: number) { /* practice tables have no other people */ }
  rematch() { /* games against the computer just start again */ }
  leave() { this.rt.destroy(); this.subs.clear(); }
}

export type RemoteJoin =
  | { kind: 'quick'; settings: TableSettings }
  | { kind: 'challenge'; settings: TableSettings }
  | { kind: 'table'; tableId: string; settings: TableSettings }
  | { kind: 'watch'; tableId: string; settings: TableSettings }
  | { kind: 'createPrivate'; settings: TableSettings }
  | { kind: 'joinPrivate'; code: string; settings: TableSettings };

export class RemoteController implements TableController {
  private view: CtlView;
  private subs = new Set<(v: CtlView) => void>();
  private off: () => void;
  constructor(join: RemoteJoin) {
    this.view = { snap: null, code: null, host: false, online: true, error: null, settings: join.settings, kicked: null, conn: 'ok' };
    const t0 = Date.now(), openAtStart = net.isOpen();
    clickMark.ctl = t0; clickMark.sent = false;
    let reported = false, joinedAt = 0;
    const offMsg = net.on((m) => {
      if (m.t === 'joined' && !joinedAt) joinedAt = Date.now() - t0;
      if (m.t === 'snap' && !reported) { reported = true; net.send({ t: 'perf', ms: Date.now() - t0, open: openAtStart, waited: joinedAt }); }
      if (m.t === 'watching') { this.watchId = m.tableId; this.update({ watching: true, settings: m.settings, error: null, conn: 'ok' }); }
      else if (m.t === 'joined') { this.tableId = m.tableId; this.update({ wallet: !!m.wallet, code: m.code, host: m.host, settings: m.settings, error: null, conn: 'ok' }); }
      else if (m.t === 'snap') this.update({ snap: { ...m.snap, state: this.watchId ? { ...m.snap.state, mySeat: 0 } : m.snap.state, skew: m.snap.serverNow ? m.snap.serverNow - Date.now() : 0 } });   // a watcher sees the table from the first seat, with no cards of their own
      else if (m.t === 'error') this.update({ error: m.message });
      else if (m.t === 'kicked') this.update({ kicked: m.reason });
      else if (m.t === 'rematch') this.update({ rematch: m.cancelled ? { votes: [], humans: [], deadline: 0, cancelled: true } : { votes: m.votes, humans: m.humans, deadline: m.deadline } });
      else if (m.t === 'rematchTo') this.update({ rematch: { ...(this.view.rematch ?? { votes: [], humans: [], deadline: 0 }), to: m.code } });
      else if (m.t === 'tableGone') this.update({ conn: 'gone', forfeited: !!m.forfeit });
    });
    // dropped connection: show it, and once reconnected ask for our seat back
    let wasOnline = net.status === 'online';
    const offStatus = net.onStatus((s) => {
      if (s !== 'online' && wasOnline && (this.tableId || this.watchId)) this.update({ conn: 'lost' });
      if (s === 'online' && !wasOnline && this.watchId) { net.send({ t: 'watch', tableId: this.watchId }); this.update({ conn: 'ok' }); }
      else if (s === 'online' && !wasOnline && this.tableId) net.send({ t: 'rejoin', tableId: this.tableId });
      wasOnline = s === 'online';
    });
    this.off = () => { offMsg(); offStatus(); };
    net.hello();
    if (join.kind === 'quick') net.send({ t: 'quick', settings: join.settings });
    else if (join.kind === 'challenge') net.send({ t: 'challenge', bet: join.settings.bet });
    else if (join.kind === 'table') net.send({ t: 'join', tableId: join.tableId });
    else if (join.kind === 'watch') net.send({ t: 'watch', tableId: join.tableId });
    else if (join.kind === 'createPrivate') net.send({ t: 'createPrivate', settings: join.settings });
    else net.send({ t: 'joinPrivate', code: join.code });
  }
  private tableId: string | null = null;
  private watchId: string | null = null;
  private update(p: Partial<CtlView>) { this.view = { ...this.view, ...p }; this.subs.forEach((f) => f(this.view)); }
  subscribe(f: (v: CtlView) => void) { this.subs.add(f); f(this.view); return () => { this.subs.delete(f); }; }
  act(a: Action) { if (!this.watchId) net.send({ t: 'act', action: a }); }
  chat(text: string) { if (!this.watchId) net.send({ t: 'chat', text }); }
  gift(to: number | 'all', giftId: string, cost?: number) { if (!this.watchId) net.send({ t: 'gift', to, gift: giftId, cost }); }
  fillBots() { if (!this.watchId) net.send({ t: 'fillBots' }); }
  remove(seat: number) { if (!this.watchId) net.send({ t: 'remove', seat }); }
  rematch() { if (!this.watchId) net.send({ t: 'rematch' }); }
  leave() { net.send(this.watchId ? { t: 'unwatch' } : { t: 'leave' }); this.watchId = null; this.off(); this.subs.clear(); }
}
