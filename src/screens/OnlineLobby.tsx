import { t as tr } from '../lib/i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Avatar, Coin, Icon } from '../components/ui';
import { TableShape } from '../components/TableShape';
import { cityForBet, fmt, isMutedId, MAX_STEPS, MIN_STEPS, profile, useProfile } from '../lib/profile';
import type { Mode } from '../../shared/engine';
import { net, NetStatus } from '../lib/net';
import type { TableSummary } from '../../shared/protocol';
import { ChatPanel, type ChatLine } from './Table';
import { toast } from '../lib/toast';
import { sfx } from '../lib/sound';
import { store } from '../lib/payments';
import { highRoller, highRollerTheme, themeById, themeVars } from '../lib/themes';
import { CreateTableModal, RoomTypeModal, StartRequest } from './modals';
import type { OnlineCounts, WhoRow } from '../../shared/protocol';
import { CityRing, lookFor } from '../components/CityRing';
import { fmtWhen, useTypingWindow } from '../lib/typing';
import { PollButton } from './PollModal';

/** Order joining players are seated in (matches the server): partners sit across from each other. */
const joinSeat = (t: TableSummary) => {
  const order = t.settings.mode === 'partners' ? [0, 2, 1, 3] : [0, 1, 2, 3];
  return order.find((i) => !t.seats[i]) ?? -1;
};

export function OnlineLobby({ onBack, onStart }: { onBack: () => void; onStart: (r: StartRequest) => void }) {
  const typingWin = useTypingWindow();
  const p = useProfile();
  const [mode, setMode] = useState<Mode>('partners');
  const [minF, setMinF] = useState<number | null>(null);
  const [maxF, setMaxF] = useState<number | null>(null);
  const [live, setLive] = useState<TableSummary[] | null>(null);
  const [status, setStatus] = useState<NetStatus>(net.status);
  const [creating, setCreating] = useState<null | 'pick' | Mode>(null);
  const [online, setOnline] = useState<OnlineCounts | null>(null);

  useEffect(() => net.onStatus(setStatus), []);

  // lobby-wide chat: everyone standing in the lobby can read and answer
  const [chatOpen, setChatOpen] = useState(false);
  const [lines, setLines] = useState<ChatLine[]>([]);
  const [unread, setUnread] = useState(0);
  const [who, setWho] = useState<{ people: WhoRow[]; total: number } | null>(null);
  const chatShown = useRef(false);
  useEffect(() => { chatShown.current = chatOpen; if (chatOpen) setUnread(0); }, [chatOpen]);
  useEffect(() => {
    const mineId = () => profile.get().id;
    const conv = (l: { id: number; pid: string; name: string; avatar: string; text: string }): ChatLine => ({ id: l.id, pid: l.pid, name: l.name, avatar: l.avatar, text: l.text, mine: l.pid === mineId() });
    const off = net.on((m) => {
      if (m.t === 'welcome') net.send({ t: 'gchatOpen' });   // after a reconnect: ask for the room again
      if (m.t === 'gchatLog') setLines(m.lines.map(conv));
      if (m.t === 'gwhoList') setWho({ people: m.people, total: m.total });
      if (m.t === 'gchatLine') {
        setLines((old) => [...old.filter((x) => x.id !== m.line.id), conv(m.line)].slice(-60));
        if (m.line.pid !== mineId() && !chatShown.current && !isMutedId(profile.get(), m.line.pid)) setUnread((u) => u + 1);
      }
      if (m.t === 'error' && chatShown.current) toast(m.message);
    });
    net.send({ t: 'gchatOpen' });
    return () => { off(); net.send({ t: 'gchatClose' }); };
  }, []);
  useEffect(() => {   // while the chat is open, refresh the "Who's on" list every 10 seconds
    if (!chatOpen) return;
    net.send({ t: 'gwho' });
    const t = setInterval(() => net.send({ t: 'gwho' }), 10_000);
    return () => clearInterval(t);
  }, [chatOpen]);
  useEffect(() => {
    const off = net.on((m) => { if (m.t === 'tables') { setLive(m.tables); setOnline(m.online); } if (m.t === 'welcome') setOnline(m.online); });
    net.send({ t: 'list' });
    const t = setInterval(() => net.send({ t: 'list' }), 3000);
    return () => { off(); clearInterval(t); };
  }, []);

  const tables = useMemo(() => (live ?? [])
    .filter((t) => t.settings.mode === mode && (minF === null || t.settings.minPoints === minF) && (maxF === null || t.settings.maxPoints === maxF))
    .sort((a, b) => Number(!!b.settings.challenge) - Number(!!a.settings.challenge) || Number(b.phase === 'waiting') - Number(a.phase === 'waiting') || a.settings.bet - b.settings.bet), [live, mode, minF, maxF]);

  const cycle = (arr: number[], v: number | null, dir: 1 | -1) => {
    const opts = [null, ...arr];
    return opts[(opts.indexOf(v) + dir + opts.length) % opts.length];
  };

  const watch = (t: TableSummary) => {
    sfx.click();
    const s = t.settings;
    onStart({ mode: s.mode, bet: s.bet, minPoints: s.minPoints, maxPoints: s.maxPoints, via: 'watch', tableId: t.id });
  };

  const join = (t: TableSummary) => {
    if (t.phase !== 'waiting' || joinSeat(t) < 0) return;
    if (p.coins < t.settings.bet * (t.settings.challenge ? 2 : 1)) { store.open({ tab: 'coins', need: t.settings.bet }); return; }
    sfx.click();
    const s = t.settings;
    onStart({ mode: s.mode, bet: s.bet, minPoints: s.minPoints, maxPoints: s.maxPoints, via: 'table', tableId: t.id });
  };

  return (
    <div className="screen online-lobby city-bg">
      <header className="ol-head">
        <button className="back-btn" onClick={() => { sfx.click(); onBack(); }} aria-label={tr("Back to lobby")}><Icon name="left" size={28} /></button>
        <div className="ol-box">
          <span className="ol-label">{tr("ROOM TYPE")}</span>
          <div className="ol-ctl">
            <button aria-label={tr("Previous room type")} onClick={() => setMode(mode === 'solo' ? 'partners' : 'solo')}><Icon name="left" size={18} /></button>
            <b><img className="ol-mode-img" src={`/ui/lobby/ol-${mode}.webp`} alt="" aria-hidden="true" />{mode.toUpperCase()}</b>
            <button aria-label={tr("Next room type")} onClick={() => setMode(mode === 'solo' ? 'partners' : 'solo')}><Icon name="right" size={18} /></button>
          </div>
        </div>
        <div className="ol-box wide">
          <span className="ol-label">{tr("GAME ENDING POINTS")}</span>
          <div className="ol-dual">
            <div className="ol-ctl"><em>{tr("MIN")}</em>
              <button aria-label={tr("Previous minimum")} onClick={() => setMinF(cycle(MIN_STEPS, minF, -1))}><Icon name="minus" size={16} /></button>
              <b>{minF ?? 'ANY'}</b>
              <button aria-label={tr("Next minimum")} onClick={() => setMinF(cycle(MIN_STEPS, minF, 1))}><Icon name="plus" size={16} /></button></div>
            <div className="ol-ctl"><em>{tr("MAX")}</em>
              <button aria-label={tr("Previous maximum")} onClick={() => setMaxF(cycle(MAX_STEPS, maxF, -1))}><Icon name="minus" size={16} /></button>
              <b>{maxF ?? 'ANY'}</b>
              <button aria-label={tr("Next maximum")} onClick={() => setMaxF(cycle(MAX_STEPS, maxF, 1))}><Icon name="plus" size={16} /></button></div>
          </div>
        </div>
        <button className="round-ui ol-chat" onClick={() => { sfx.click(); setChatOpen(true); }} aria-label={tr("Open lobby chat")}><Icon name="chat" size={26} /><span className="ol-chat-word">{tr("CHAT")}</span>{unread > 0 && <span className="badge">{unread > 9 ? "9+" : unread}</span>}</button>
        <div className="coins-pill small"><Coin size={26} /><span className="coins-num">{fmt(p.coins)}</span></div>
      </header>
      {typingWin && <div className="typing-banner" role="status">💬 {typingWin.from > Date.now() ? tr("Free typing chat for everyone: {a} to {b}", { a: fmtWhen(typingWin.from), b: fmtWhen(typingWin.until) }) : tr("Typing chat is free for everyone until {b}", { b: fmtWhen(typingWin.until) })}</div>}

      <PollButton where="lobby" top={typingWin ? 196 : 138} />

      <div className="lt-row">
        <button className="lt-create" onClick={() => { sfx.click(); setCreating('pick'); }} aria-label={tr("Create a table")}>
          <img className="lt-create-img" src="/ui/lobby/ol-create.webp" alt="" aria-hidden="true" draggable={false} />
          <span className="lt-create-txt">{tr("CREATE TABLE")}</span>
        </button>
        {tables.map((t) => <LobbyTable key={t.id} t={t} poor={p.coins < t.settings.bet} onJoin={() => join(t)} onWatch={() => watch(t)} />)}
        {tables.length === 0 && (
          <div className="lt-empty" role="status">
            <img className="lt-empty-img" src="/ui/lobby/ol-empty.webp" alt="" aria-hidden="true" draggable={false} />
            <div className="lt-empty-txt">
            {status !== 'online' ? (
              <><b>{tr("Can’t reach the game server")}</b><p>{tr("Live tables appear here when you’re online. You can still play against the computer from PLAY NOW.")}</p></>
            ) : live === null ? (
              <b>{tr("Looking for tables…")}</b>
            ) : (
              <><b>No one is playing {mode === 'partners' ? 'Partners' : 'Solo'} right now</b>
                <p>{tr("Tables with real players show up here as soon as someone sits down. Create one and others can join you.")}</p></>
            )}
            {status === 'online' && live !== null && <button className="lt-empty-btn" onClick={() => { sfx.click(); setCreating('pick'); }}>{tr("CREATE A TABLE")}</button>}
            </div>
          </div>
        )}
      </div>

      {chatOpen && <ChatPanel view={null} me={-1} lines={lines} who={who} title={tr("Lobby chat")} onClose={() => setChatOpen(false)} onSend={(t) => net.send({ t: 'gchat', text: t })} />}
      {creating === 'pick' && (
        <RoomTypeModal title={tr("CHOOSE YOUR TABLE")} online={status === 'online' ? online : null} onClose={() => setCreating(null)} onPick={(m) => { setMode(m); setCreating(m); }} />
      )}
      {(creating === 'solo' || creating === 'partners') && (
        <CreateTableModal mode={creating} onClose={() => setCreating(null)}
          onCreate={(s) => { const m = creating; setCreating(null); onStart({ ...s, mode: m, via: status === 'online' ? 'quick' : 'local' }); }} />
      )}
    </div>
  );
}

function LobbyTable({ t, poor, onJoin, onWatch }: { t: TableSummary; poor: boolean; onJoin: () => void; onWatch: () => void }) {
  const city = t.settings.city || cityForBet(t.settings.bet);
  const look = lookFor(city);
  const hr = highRoller(t.settings.bet);
  const waiting = t.phase === 'waiting';
  const mine = joinSeat(t);
  // show the table from the seat you'd take: that seat is the PLAY button at the bottom
  const base = mine >= 0 ? mine : 0;
  const pos = ['bottom', 'left', 'top', 'right'];
  const partners = t.settings.mode === 'partners';
  const humans = t.seats.filter((s) => s && !s.bot).length;
  return (
    <div className={`lt ${poor ? 'poor' : ''} ${waiting ? '' : 'busy'}${t.settings.challenge ? ' lt-ch' : ''}${hr ? ` hr hr-${hr}` : ''}`} style={themeVars(hr ? highRollerTheme(hr) : themeById(look.theme))}>
      {t.settings.challenge && <span className="lt-hr-badge lt-challenge">⚔ CHALLENGE · WIN {fmt(t.settings.bet * 4)}</span>}
      {hr > 0 && <span className="lt-hr-badge">{hr === 2 ? '◆ DIAMOND' : '♛ HIGH ROLLER'}</span>}
      <TableShape scale={0.62} emblem={false} />
      <div className="lt-felt">
        <div className="lt-city"><span>{city}</span><CityRing gem={look.gem} /></div>
        <div className="lt-pills">
          <span className="lt-pill">{fmt(t.settings.bet)} <Coin size={30} /></span>
          <span className="lt-pill">{t.settings.minPoints}/{t.settings.maxPoints}</span>
        </div>
        <span className="lt-status">{waiting ? `${humans} real player${humans === 1 ? '' : 's'} waiting` : 'GAME IN PROGRESS'}</span>
      </div>
      {[0, 1, 2, 3].map((seat) => {
        const rel = (seat - base + 4) % 4;
        const where = pos[rel];
        if (rel === 0 && mine >= 0) return null; // your seat = PLAY button
        const s = t.seats[seat];
        const friendly = partners ? rel === 2 : false;
        return (
          <span key={seat} className={`lt-seat at-${where} ${friendly ? 'blue' : 'red'}`}>
            {s ? <><span className="bezel" /><Avatar k={s.avatar} size={78} name={s.name} /><small className="lt-name">{s.name}</small></> : <span className="lt-q">?</span>}
          </span>
        );
      })}
      {waiting && mine >= 0 ? (
        <button className="lt-play" onClick={onJoin} aria-label={`Play at ${city} table, bet ${fmt(t.settings.bet)}`}>
          <span className="lt-arrow">↑</span><b>{tr("PLAY")}</b>
        </button>
      ) : (
        <button className="lt-live lt-watch" onClick={onWatch} aria-label={`Watch the ${city} game, bet ${fmt(t.settings.bet)}`}>{tr("👁 WATCH")}</button>
      )}
    </div>
  );
}


/** Gold-rimmed, table-shaped tile (with the seat notch at the bottom) and a raised gold plus. */
const OUTER = 'M44 10 H276 Q310 10 310 44 V136 Q310 170 276 170 H222 C206 170 204 142 186 142 H134 C116 142 114 170 98 170 H44 Q10 170 10 136 V44 Q10 10 44 10 Z';
const INNER = 'M50 22 H270 Q298 22 298 50 V130 Q298 158 270 158 H226 C212 158 208 130 186 130 H134 C112 130 108 158 94 158 H50 Q22 158 22 130 V50 Q22 22 50 22 Z';
const PLUS = 'M148 44 H172 Q178 44 178 50 V72 H200 Q206 72 206 78 V100 Q206 106 200 106 H178 V128 Q178 134 172 134 H148 Q142 134 142 128 V106 H120 Q114 106 114 100 V78 Q114 72 120 72 H142 V50 Q142 44 148 44 Z';
function CreateTableArt() {
  return (
    <svg className="lt-create-art" viewBox="0 0 320 184" aria-hidden="true">
      <defs>
        <linearGradient id="ct-rim" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#fff4c2" /><stop offset=".22" stopColor="#f5c84a" /><stop offset=".55" stopColor="#a8700c" /><stop offset=".8" stopColor="#f0be45" /><stop offset="1" stopColor="#7a4e05" /></linearGradient>
        <radialGradient id="ct-felt" cx=".5" cy=".42" r=".7"><stop offset="0" stopColor="#5a4fd6" /><stop offset=".6" stopColor="#3a2f9e" /><stop offset="1" stopColor="#1f1863" /></radialGradient>
        <pattern id="ct-pat" width="26" height="26" patternUnits="userSpaceOnUse"><path d="M13 5 C10 9 6 11 6 14 C6 16.5 8 17.6 10 17.4 C11 17.3 11.8 16.8 12.3 16.2 C12.1 17.7 11.4 18.8 10.2 19.6 H15.8 C14.6 18.8 13.9 17.7 13.7 16.2 C14.2 16.8 15 17.3 16 17.4 C18 17.6 20 16.5 20 14 C20 11 16 9 13 5 Z" fill="#fff" fillOpacity=".06" /></pattern>
        <linearGradient id="ct-plus" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#fff6c8" /><stop offset=".35" stopColor="#ffd04a" /><stop offset=".75" stopColor="#d18f12" /><stop offset="1" stopColor="#f6c84c" /></linearGradient>
        <filter id="ct-glow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="7" /></filter>
      </defs>
      <path d={OUTER} transform="translate(0 6)" fill="#2a1a00" opacity=".55" />
      <path d={OUTER} fill="url(#ct-rim)" />
      <path d={OUTER} fill="none" stroke="#fff6cf" strokeOpacity=".7" strokeWidth="1.5" />
      <path d={INNER} fill="#4a2f04" transform="translate(0 -2)" />
      <path d={INNER} fill="url(#ct-felt)" />
      <path d={INNER} fill="url(#ct-pat)" />
      <path d={INNER} fill="none" stroke="#000" strokeOpacity=".45" strokeWidth="5" />
      <ellipse cx="160" cy="89" rx="46" ry="40" fill="#ffc83d" opacity=".45" filter="url(#ct-glow)" className="ct-glow" />
      <path d={PLUS} transform="translate(0 6)" fill="#6a4204" />
      <path d={PLUS} transform="translate(0 3)" fill="#a8700c" />
      <path d={PLUS} fill="url(#ct-plus)" stroke="#7a4e05" strokeWidth="1.5" />
      <path d="M146 50 H174 M120 78 H142 M178 78 H200" stroke="#fffbe6" strokeOpacity=".8" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}
