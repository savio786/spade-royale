// A running table: game state + bot turns + timers + chat.
// Used in the browser for offline play (one human, three bots) and on the
// server for online/private tables (up to four humans, bots fill the gaps).
import { CITIES, PublicStats, Action, applyAction, createGame, GameState, isFull, PublicState, RuleError, Seat, sideOf, startRound, TableSettings, viewFor } from './engine';
import { logAction } from './playlog';
import { botBid, botPlay, BOT_LINES, BOT_NAMES, pick, skilledBid, skilledPlay, botSkillAt } from './bot';
import { GIFT_BY_ID, MAX_GIFTS_PER_SEAT } from './gifts';
import { BOT_PHOTOS } from './botphotos';

/** A gift sitting on a player for this game: which gift and who bought it. */
export interface SeatGift { id: string; by: string }
export interface ChatMsg { id: number; seat: number; name: string; text: string; ts: number; system?: boolean }
export interface Snapshot {
  state: PublicState; chat: ChatMsg[];
  gifts: SeatGift[][];           // gifts bought for each seat during this game (oldest first)
  turnDeadline: number | null;   // when the current human turn auto-plays
  turnTotal: number | null;      // length of a turn (ms)
  missed: number[];              // turns each seat let run out during this game
  maxMissed: number;             // removed from the table when reached
  fillAt: number | null;         // when computer players fill the empty seats (waiting tables)
  startAt: number | null;        // full table: when the game starts · round summary: when the next hand is dealt
  ready: boolean[];              // pressed Continue on the round summary
  serverNow?: number;            // the server's clock when this was sent (so a device with a wrong clock can still count down correctly)
  skew?: number;                 // filled in by the device on arrival: server clock minus this device's clock (ms)
}

export interface RuntimeOptions {
  /** auto-fill empty seats with bots after this many ms (null = never, host must start) */
  fillBotsAfterMs: number | null;
  /** auto-play for a human who doesn't act in time (null = wait forever) */
  turnTimeoutMs: number | null;
  /** time to bid (defaults to turnTimeoutMs): bidding gets a little longer than playing a card */
  bidTimeoutMs?: number;
  /** timed-out turns during one game before a player is removed (default 3); acting in between does not reset it */
  maxMissedTurns?: number;
  /** called when a player is removed for inactivity, before their seat goes to a computer player */
  onInactive?: (seat: number, playerId: string) => void;
  botSpeed?: number; // 1 = normal
  /** the player who set up the table: they deal first, so they act last in round 1 (the deal then moves to the next player each round) */
  hostId?: string;
  /** a player still on the face-down "See your cards?" prompt when their bidding time runs out gets their cards turned over and this long to bid before the computer does (default 5 s, 0 = off) */
  bidGraceMs?: number;
  /** countdown before the first deal once all four seats are filled (default 10 s) */
  startDelayMs?: number;
  /** longest the round summary stays up if not everyone presses Continue (default 15 s) */
  summaryMs?: number;
}

const CARTOON = Array.from({ length: 24 }, (_, i) => `a${i + 1}`);
// Human portraits p1–p24 and the names that match them (keep in step with src/components/people.tsx).
export const PEOPLE_NAMES = ['Marcus Bennett', 'Sofia Romano', 'Jake Mitchell', 'Aiyana Begay', 'Mei Chen', 'Andre Williams', 'Priya Sharma', 'Carlos Mendoza',
  'Grace Okafor', 'Ethan Carter', 'Hana Sullivan', 'Omar Haddad', 'Rosa Delgado', 'Luca Moretti', 'Kenji Tanaka', 'Lena Fischer',
  'Bella Russo', 'Jordan Hayes', 'Camila Torres', 'Ryan Cooper', 'Zara Mensah', 'Mateo Alvarez', 'Ava Thompson', 'Dante Brooks'];
let botCounter = 0;
/** Computer players are always one of the illustrated people, with the matching name. */
function botStats(level: number): PublicStats {
  const r = (a: number, b: number) => a + Math.random() * (b - a);
  const played = Math.round(level * r(3, 7) + r(5, 30));
  const rate = r(0.42, 0.72);
  const won = Math.round(played * rate);
  const nil = Math.round(played * r(0.15, 0.45)), blind = Math.round(nil * r(0, 0.12));
  const rings: Record<string, number> = {};
  const reach = Math.min(CITIES.length, 1 + Math.floor(level / 10));
  for (let i = 0; i < reach; i++) if (Math.random() < 0.93) rings[CITIES[i]] = Math.max(1, Math.round(won * r(0.05, 0.4) / (i + 1)));
  return { coins: Math.round(level * level * r(400, 2500) + r(5000, 60000)), played, won,
    last5: Array.from({ length: 5 }, () => (Math.random() < rate ? 'W' : 'L')).join(''),
    nil, nilMade: Math.round(nil * r(0.65, 0.92)), blind, blindMade: Math.round(blind * r(0.4, 0.8)), rings };
}
export function makeBot(exclude: string[] = []): Seat {
  const lvl = 5 + Math.floor(Math.random() * 60);
  const base = { id: `bot:${++botCounter}`, level: lvl, bot: true, stats: botStats(lvl) };
  // computer players with a real picture come first: most of the time (80%) one of them sits down, if any are still free
  const photos = BOT_PHOTOS.filter((b) => !exclude.includes(b.name));
  if (photos.length && Math.random() < 0.8) { const b = pick(photos); return { ...base, name: b.name, avatar: b.id }; }
  const free = PEOPLE_NAMES.map((n, i) => [n, i] as const).filter(([n]) => !exclude.includes(n));
  if (free.length) { const [name, i] = pick(free); return { ...base, name, avatar: `p${i + 1}` }; }
  const names = BOT_NAMES.filter((n) => !exclude.includes(n));
  return { ...base, name: pick(names.length ? names : BOT_NAMES), avatar: pick(CARTOON) };
}

export class TableRuntime {
  g: GameState;
  chat: ChatMsg[] = [];
  /** gifts bought for each seat; a table plays one game, so these stay until the game is over */
  private gifts: SeatGift[][] = [[], [], [], []];
  private listeners = new Map<string, { seat: number; fn: (s: Snapshot) => void }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private fillTimer: ReturnType<typeof setTimeout> | null = null;
  private fillAt: number | null = null;
  private startAt: number | null = null;
  private ready = [false, false, false, false];
  private deadline: number | null = null;
  private missed = [0, 0, 0, 0];
  private autoActing = false;
  private grace: number | null = null;     // length of the next human turn, when it is a short "bid now" extension
  private turnMs: number | null = null;     // length of the turn that is running now
  private msgId = 0;
  private destroyed = false;
  onGameOver?: (g: GameState) => void;

  constructor(settings: TableSettings, private opts: RuntimeOptions) {
    this.g = createGame(settings);
  }

  // ---------- seats ----------
  /** `held` are seats kept for other people (a rematch table): this player may not take them. */
  addHuman(p: Omit<Seat, 'bot'>, preferredSeat?: number, held: number[] = []): number {
    const existing = this.g.seats.findIndex((s) => s?.id === p.id);
    if (existing >= 0) {
      const seats = this.g.seats.slice();
      seats[existing] = { ...p, bot: false };
      this.g = { ...this.g, seats };
      return existing;
    }
    if (this.g.phase !== 'waiting') return -1;
    // in Partners, the second person to join sits across from the first (as partner)
    const order = this.g.settings.mode === 'partners' ? [0, 2, 1, 3] : [0, 1, 2, 3];
    let seat = preferredSeat !== undefined && !this.g.seats[preferredSeat] ? preferredSeat : (order.find((i) => !this.g.seats[i] && !held.includes(i)) ?? -1);
    if (seat < 0) return -1;
    const seats = this.g.seats.slice();
    seats[seat] = { ...p, bot: false };
    this.g = { ...this.g, seats };
    this.system(`${p.name} joined the table`);
    this.armSeatTimer(); // a fresh countdown for the next empty seat
    this.changed();
    return seat;
  }

  removeHuman(id: string) {
    const idx = this.g.seats.findIndex((s) => s?.id === id);
    if (idx < 0) return;
    for (const [k, l] of this.listeners) if (l.seat === idx) this.listeners.delete(k);
    const seats = this.g.seats.slice();
    const name = seats[idx]!.name;
    if (this.g.phase === 'waiting') seats[idx] = null;
    else seats[idx] = { ...makeBot(), name: `${name} (bot)` };
    this.missed[idx] = 0;
    this.gifts[idx] = []; // gifts were for the player who left, not the computer taking the seat
    this.g = { ...this.g, seats };
    this.system(`${name} left the table`);
    if (this.g.phase === 'waiting') { if (this.humanCount() > 0) this.armSeatTimer(); else this.clearSeatTimer(); }
    this.changed();
  }

  /** Each empty seat gets its own countdown: if no real player takes it in time, one computer player sits down and the next seat's countdown starts. */
  private armSeatTimer(fast = false) {
    this.clearSeatTimer();
    const base = this.opts.fillBotsAfterMs;
    const ms = base === null ? null : fast ? Math.max(2500, Math.round(base / 2)) : base; // once a computer player has sat down, the rest of the table fills quicker
    if (ms === null || this.destroyed || this.g.phase !== 'waiting' || !this.g.seats.some((s) => !s)) return;
    this.fillAt = Date.now() + ms;
    this.fillTimer = setTimeout(() => {
      this.fillTimer = null; this.fillAt = null;
      if (this.destroyed || this.g.phase !== 'waiting') return;
      const free = this.g.seats.findIndex((s) => !s);
      if (free < 0) return;
      const seats = this.g.seats.slice();
      seats[free] = makeBot(seats.filter(Boolean).map((s) => s!.name));
      this.g = { ...this.g, seats };
      if (Math.random() < 0.5) setTimeout(() => this.say(free, pick(BOT_LINES.greet)), 600 + Math.random() * 1500);
      this.armSeatTimer(true);
      this.changed();
    }, ms);
  }
  private clearSeatTimer() {
    if (this.fillTimer) { clearTimeout(this.fillTimer); this.fillTimer = null; }
    this.fillAt = null;
  }

  /** Seat computer players in exactly these empty seats (used to build a rematch table around the people who said yes). */
  seatBots(seats: number[]) {
    if (this.destroyed || this.g.phase !== 'waiting') return;
    const list = this.g.seats.slice();
    for (const i of seats) if (!list[i]) list[i] = makeBot(list.filter(Boolean).map((x) => x!.name));
    this.g = { ...this.g, seats: list };
    this.changed();
  }

  humanCount() { return this.g.seats.filter((s) => s && !s.bot).length; }

  /** Seat bots one by one with a small delay, like players arriving. */
  fillWithBots(stagger = 700) {
    if (this.fillTimer) { clearTimeout(this.fillTimer); this.fillTimer = null; }
    this.fillAt = null;
    const addOne = () => {
      if (this.destroyed || this.g.phase !== 'waiting') return;
      const free = this.g.seats.findIndex((s) => !s);
      if (free < 0) return;
      const seats = this.g.seats.slice();
      const bot = makeBot(seats.filter(Boolean).map((s) => s!.name));
      seats[free] = bot;
      this.g = { ...this.g, seats };
      if (Math.random() < 0.5) setTimeout(() => this.say(free, pick(BOT_LINES.greet)), 600 + Math.random() * 1500);
      this.changed();
      if (seats.some((s) => !s)) setTimeout(addOne, stagger * (0.6 + Math.random() * 0.8));
    };
    addOne();
  }

  // ---------- listeners ----------
  subscribe(key: string, seat: number, fn: (s: Snapshot) => void) {
    this.listeners.set(key, { seat, fn });
    fn(this.snapshot(seat));
    return () => this.listeners.delete(key);
  }
  snapshot(seat: number): Snapshot {
    return { state: viewFor(this.g, seat), chat: this.chat.slice(-60), gifts: this.gifts.map((a) => a.slice()), turnDeadline: this.deadline, turnTotal: this.turnMs ?? this.opts.turnTimeoutMs, missed: this.missed.slice(), maxMissed: this.opts.maxMissedTurns ?? 3, fillAt: this.g.phase === 'waiting' ? this.fillAt : null, startAt: this.startAt, ready: this.ready.slice(), serverNow: Date.now() };
  }
  private emit() {
    for (const l of this.listeners.values()) l.fn(this.snapshot(l.seat));
  }

  // ---------- chat ----------
  say(seat: number, text: string) {
    const s = this.g.seats[seat];
    if (!s) return;
    const clean = String(text).replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!clean) return;
    this.chat.push({ id: ++this.msgId, seat, name: s.name, text: clean, ts: Date.now() });
    if (this.chat.length > 200) this.chat.splice(0, this.chat.length - 200);
    this.emit();
    if (!s.bot) {
      // a bot sometimes answers
      const bots = this.g.seats.map((x, i) => (x?.bot ? i : -1)).filter((i) => i >= 0);
      if (bots.length && Math.random() < 0.45) setTimeout(() => this.say(pick(bots), pick(BOT_LINES.reply)), 900 + Math.random() * 1800);
    }
  }
  /**
   * Buy a gift for one seat, or for every player at the table ("a round"). It shows on the player for the rest of this game.
   * Returns how many players received it (0 = nothing happened: unknown gift, empty seat…), so the caller can charge for exactly that many.
   */
  gift(from: number, to: number | 'all', giftId: string): number {
    const gf = GIFT_BY_ID[giftId], buyer = this.g.seats[from];
    if (!gf || !buyer) return 0;
    const seated = this.g.seats.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);
    const targets = to === 'all' ? seated : Number.isInteger(to) && seated.includes(to as number) ? [to as number] : [];
    for (const t of targets) {
      this.gifts[t].push({ id: gf.id, by: buyer.name });
      if (this.gifts[t].length > MAX_GIFTS_PER_SEAT) this.gifts[t].shift();
      // hidden chat line: tells every screen to play the "flying gift" animation (the chat panel skips lines starting with 🎁:)
      this.chat.push({ id: ++this.msgId, seat: from, name: buyer.name, text: `🎁:${t}:${gf.id}`, ts: Date.now() });
    }
    if (this.chat.length > 200) this.chat.splice(0, this.chat.length - 200);
    if (targets.length) this.emit();
    return targets.length;
  }
  private system(text: string) {
    this.chat.push({ id: ++this.msgId, seat: -1, name: '', text, ts: Date.now(), system: true });
  }

  // ---------- actions ----------
  act(seat: number, a: Action): string | null {
    if ('seat' in a && a.seat !== seat) return 'Not your seat';
    if (a.type === 'ready') {
      if (this.g.phase !== 'roundEnd' || this.ready[seat]) return null;
      this.ready[seat] = true;
      const humans = this.g.seats.map((s, i) => (s && !s.bot ? i : -1)).filter((i) => i >= 0);
      if (humans.every((i) => this.ready[i])) { this.startAt = Date.now() + 700; if (this.timer) clearTimeout(this.timer); this.timer = setTimeout(() => { this.timer = null; if (!this.destroyed) this.act(-1, { type: 'nextRound' }); }, 700); }
      this.emit();
      return null;
    }
    try {
      logAction(this.g, a);
      this.g = applyAction(this.g, a);
    } catch (e) {
      if (e instanceof RuleError) return e.message;
      throw e;
    }
    if (a.type === 'bid' && a.bid === 0 && this.g.seats[seat]?.bot && Math.random() < 0.6) this.say(seat, pick(BOT_LINES.nil));
    this.changed();
    return null;
  }

  private changed() {
    if (this.destroyed) return;
    this.schedule();
    this.emit();
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.deadline = null;
    this.turnMs = null;
    const g = this.g;
    const speed = this.opts.botSpeed ?? 1;
    const later = (ms: number, fn: () => void) => { this.timer = setTimeout(() => { this.timer = null; if (!this.destroyed) fn(); }, ms * speed); };

    if (g.phase !== 'roundEnd') this.ready = [false, false, false, false];
    if (g.phase === 'waiting') {
      if (!isFull(g)) { this.startAt = null; return; }
      // everyone is seated: count down, then deal
      const delay = this.opts.startDelayMs ?? 10_000;
      if (!this.startAt) this.startAt = Date.now() + delay;
      this.timer = setTimeout(() => { this.timer = null; if (this.destroyed || !isFull(this.g)) return; this.startAt = null; const hs = this.opts.hostId ? this.g.seats.findIndex((x) => x?.id === this.opts.hostId && !x?.bot) : -1; this.g = startRound(hs >= 0 ? { ...this.g, dealer: hs } : this.g); this.system('New game — good luck!'); this.changed(); }, Math.max(0, this.startAt - Date.now()));
      return;
    }
    if (g.phase !== 'roundEnd') this.startAt = null;
    if (g.phase === 'trickEnd') return later(1150, () => this.act(-1, { type: 'collect' }));
    if (g.phase === 'roundEnd') {
      this.roundChatter();
      if (!this.startAt) this.startAt = Date.now() + (this.opts.summaryMs ?? 15_000);
      this.timer = setTimeout(() => { this.timer = null; if (!this.destroyed) this.act(-1, { type: 'nextRound' }); }, Math.max(0, this.startAt - Date.now()));
      return;
    }
    if (g.phase === 'gameOver') {
      this.roundChatter();
      if (!this.gameOverFired) { this.gameOverFired = true; this.onGameOver?.(g); }
      return;
    }
    const seat = g.turn;
    // computer players: the table's level (medium below 50K, high from 50K, expert from 100K). A timed-out human always gets the best move.
    // A computer player whose PARTNER is a person never plays below high: a loose partner costs the human the game, a loose opponent doesn't.
    const isBot = !!g.seats[seat]?.bot;
    const skill = botSkillAt(g, seat);
    const auto = () => {
      if (this.g.phase === 'bidding') this.act(seat, { type: 'bid', seat, bid: isBot ? skilledBid(this.g, seat, skill) : botBid(this.g, seat) });
      else if (this.g.phase === 'playing') this.act(seat, { type: 'play', seat, card: isBot ? skilledPlay(this.g, seat, skill) : botPlay(this.g, seat) });
    };
    if (g.seats[seat]?.bot) {
      const base = g.phase === 'bidding' ? 900 : 650;
      later(base + Math.random() * 600, auto);
    } else if (this.opts.turnTimeoutMs) {
      const ms = this.grace ?? (g.phase === 'bidding' ? (this.opts.bidTimeoutMs ?? this.opts.turnTimeoutMs) : this.opts.turnTimeoutMs);
      this.grace = null; this.turnMs = ms;
      this.deadline = Date.now() + ms;
      this.timer = setTimeout(() => { this.timer = null; if (!this.destroyed) this.timedOut(seat, auto); }, ms);
    }
  }

  /** A human let their turn run out: play for them from their cards, and remove them after too many in one game. */
  private timedOut(seat: number, auto: () => void) {
    const s = this.g.seats[seat];
    if (!s || s.bot) return auto();
    // Still on the face-down "See your cards?" prompt: turn the cards over and give a few more seconds to bid. This isn't a missed turn yet.
    const grace = this.opts.bidGraceMs ?? 5000;
    if (grace > 0 && this.g.phase === 'bidding' && this.g.turn === seat && this.g.revealed?.[seat] === false) {
      this.grace = grace;
      this.system(`${s.name} ran out of time, so their cards were turned over — ${Math.round(grace / 1000)} more seconds to bid`);
      this.act(seat, { type: 'reveal', seat });
      return;
    }
    this.autoActing = true;
    try { auto(); } finally { this.autoActing = false; }
    const max = this.opts.maxMissedTurns ?? 3;
    const n = ++this.missed[seat];
    if (n >= max) {
      this.system(`${s.name} was disconnected after missing ${max} turns this game`);
      this.opts.onInactive?.(seat, s.id);
      this.removeHuman(s.id);
    } else {
      this.system(`${s.name} ran out of time, so the game played for them (${n}/${max})`);
      this.emit();
    }
  }

  private chatterRound = -1;
  private gameOverFired = false;
  private roundChatter() {
    if (this.chatterRound === this.g.round) return;
    this.chatterRound = this.g.round;
    const last = this.g.history[this.g.history.length - 1];
    if (!last) return;
    this.g.seats.forEach((s, i) => {
      if (!s?.bot || Math.random() > 0.25) return;
      const d = last.delta[sideOf(this.g.settings.mode, i)];
      setTimeout(() => this.say(i, pick(d > 0 ? BOT_LINES.win : BOT_LINES.lose)), 700 + Math.random() * 2500);
    });
  }

  /** Everything needed to carry on this table's game on another server run (a restart for an update). Timers are not saved: they start again on restore. */
  exportState() {
    return { g: this.g, chat: this.chat.slice(-60), gifts: this.gifts, missed: this.missed, msgId: this.msgId, gameOverFired: this.gameOverFired };
  }
  importState(st: ReturnType<TableRuntime['exportState']>) {
    this.g = st.g; this.chat = st.chat ?? []; this.gifts = st.gifts ?? [[], [], [], []]; this.missed = st.missed ?? [0, 0, 0, 0];
    this.msgId = st.msgId ?? 0; this.gameOverFired = !!st.gameOverFired; this.chatterRound = this.g.round;
    this.system('The game server was updated. Your game carries on.');
    this.changed();
  }

  destroy() {
    this.destroyed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.fillTimer) clearTimeout(this.fillTimer);
    this.listeners.clear();
  }
}
