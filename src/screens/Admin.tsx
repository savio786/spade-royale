// Owner-only page: players who signed up, suspending cheaters, wiping winnings, player reports.
// Needs the ADMIN_KEY secret (kept in memory only; it is never saved on this device).
import { useCallback, useEffect, useMemo, useState } from 'react';

interface Row { id: string; name: string; kind: string; email: string; joined: number; lastSaved: number; banned: boolean; muted?: boolean }
interface Data { total: number; withEmail: number; byKind: Record<string, number>; rows: Row[] }
interface Rep { n: number; at: number; byName: string; targetId: string; targetName: string; reason: string; note: string; targetBanned: boolean; targetMuted?: boolean }
interface BanRow { id: string; name: string; reason: string; at: number; email?: string }
interface MuteRow { id: string; name: string; reason: string; at: number; auto?: boolean; until?: number }
interface PlayerAddr { id: string; name: string; banned: boolean; ips: { ip: string; at: number; place?: string }[] }
interface Prof { id: string; name: string; kind: string; email: string; joined: number; lastSaved: number; played: number; won: number;
  ban: { name: string; reason: string; at: number } | null; mute: { reason: string; at: number; auto?: boolean; until?: number } | null;
  reportsAgainst: { n: number; at: number; byName: string; reason: string; note: string }[]; reportsMade: number;
  ips: { ip: string; at: number; place?: string }[]; chat: { at: number; where: string; text: string; hid?: boolean }[] }
interface IpGroup { ip: string; place?: string; accounts: { id: string; name: string; last: number; banned: boolean; muted: boolean }[] }
type Tab = 'players' | 'find' | 'reports' | 'review' | 'chat' | 'muted' | 'ips' | 'addrs' | 'profile' | 'suspended' | 'stats' | 'coins' | 'announce' | 'chatlog';
interface ReviewRow { id: string; name: string; kind: string; email: string; banned: boolean; muted: boolean; week: number; allTime: number; botWins: number; onlineWins: number; signals: { k: string; text: string }[] }
interface ChatRow { id: string; name: string; kind: string; email: string; pass: boolean; passUntil: number; vip: boolean; vipUntil: number; paid: boolean }
interface Review { week: string; typical: number; auditSince: number; rows: ReviewRow[] }
interface WalletInfo { on: boolean; saved: { players: number; total: number; top: { id: string; name: string; kind: string; coins: number }[] }; live: { players: number; total: number; top: { id: string; name: string; coins: number }[] } }
interface Stats { days: { day: string; active: number; events: Record<string, number> }[]; cohort: { day: string; size: number; d1: number | null; d7: number | null }[]; note: string }
const pct = (v: number | null) => (v === null ? '–' : `${Math.round(v * 100)}%`);
const date = (t: number) => (t ? new Date(t).toLocaleString() : '');
const KIND: Record<string, string> = { email: 'Email', google: 'Google', facebook: 'Facebook', guest: 'Guest' };
const input: React.CSSProperties = { padding: '8px 10px', fontSize: 16, borderRadius: 8, border: '1px solid #6f7bd6', background: '#0b0d33', color: '#fff' };
const th: React.CSSProperties = { padding: 6, textAlign: 'left' };
const td: React.CSSProperties = { padding: 6, verticalAlign: 'top' };

/** A button that asks "Sure?" before doing something serious: click twice. */
function Confirm({ label, onGo, danger }: { label: string; onGo: () => void; danger?: boolean }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => { if (!armed) return; const t = setTimeout(() => setArmed(false), 4000); return () => clearTimeout(t); }, [armed]);
  return <button className={`pill small-pill ${armed || danger ? 'red' : ''}`} onClick={() => { if (armed) { setArmed(false); onGo(); } else setArmed(true); }}>{armed ? 'Sure? Click again' : label}</button>;
}

export function AdminPage() {
  const [key, setKey] = useState('');
  const [authed, setAuthed] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>('players');
  const [data, setData] = useState<Data | null>(null);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Row[]>([]);
  const [reports, setReports] = useState<Rep[]>([]);
  const [bans, setBans] = useState<BanRow[]>([]);
  const [mutes, setMutes] = useState<MuteRow[]>([]);
  const [ips, setIps] = useState<IpGroup[]>([]);
  const [addrs, setAddrs] = useState<PlayerAddr[]>([]);
  const [prof, setProf] = useState<Prof | null>(null);
  const [reason, setReason] = useState('');
  const [stats, setStats] = useState<Stats | null>(null);
  const [wallet, setWallet] = useState<WalletInfo | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [chatRows, setChatRows] = useState<ChatRow[]>([]);
  const [clRows, setClRows] = useState<{ at: number; id: string; name: string; where: string; text: string; hid?: boolean }[]>([]);
  const [clInfo, setClInfo] = useState({ kept: 0, since: 0 });
  const [clPlayer, setClPlayer] = useState('');
  const [clWord, setClWord] = useState('');
  const [clWhere, setClWhere] = useState('');
  const [ann, setAnn] = useState<{ recipients: number; mailReady: boolean; status: { running: boolean; total: number; sent: number; failed: number; subject: string } } | null>(null);
  const [annSubject, setAnnSubject] = useState('Free typing chat this weekend on Spade Haven');
  const [annBody, setAnnBody] = useState('Hi,\n\nThis weekend, from Friday 11:00 pm to Sunday 11:00 pm EST, everyone can type their own messages in the Spade Haven lobby chat and at the tables, free. No Chat Pass needed.\n\nOpen the game and tap the chat button to say hello. Please keep it friendly: foul language is hidden, and the report button is there if you need it.\n\nSee you at the tables!');
  const [annTest, setAnnTest] = useState('');
  const [chatOpen, setChatOpen] = useState<{ from: number; until: number } | null>(null);
  const nextDay = (dow: number, plus = 0) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + ((dow - d.getDay() + 7) % 7) + plus); return d; };
  const toLocal = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 16);
  // default window: Friday 11:00 pm EST (04:00 UTC Saturday) to Sunday 11:00 pm EST; the pickers show this device's own clock
  const estFri = (plus: number) => { const d = nextDay(5, plus); return toLocal(new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate() + 1, 4, 0))); };
  const [openFrom, setOpenFrom] = useState(() => estFri(0));
  const [openTo, setOpenTo] = useState(() => estFri(2));
  const [guests, setGuests] = useState(false);   // list guests too (they have no email)
  useEffect(() => {
    document.title = 'Owner · Spade Haven';
    const m = document.createElement('meta'); m.name = 'robots'; m.content = 'noindex,nofollow'; document.head.appendChild(m);
    return () => { m.remove(); document.title = 'Spade Haven'; };
  }, []);

  const call = useCallback(async (path: string, body?: unknown) => {
    const r = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-admin-key': key.trim(), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(r.status === 404 && path.includes('users') ? 'This page is not switched on yet: add ADMIN_KEY in Render.' : (j as { error?: string }).error || 'Something went wrong.');
    return j as never;
  }, [key]);

  const refresh = useCallback(async (t: Tab = tab, query = q, guestsFlag?: boolean) => {
    setBusy(true); setErr('');
    try {
      if (t === 'players') setData(await call(`/api/admin/users${guestsFlag ?? guests ? '?all=1' : ''}`));
      if (t === 'find') setFound(query.trim().length >= 2 ? ((await call(`/api/admin/find?q=${encodeURIComponent(query.trim())}`)) as { rows: Row[] }).rows : []);
      if (t === 'reports') setReports(((await call('/api/admin/reports')) as { rows: Rep[] }).rows);
      if (t === 'stats') setStats(await call('/api/admin/analytics'));
      if (t === 'coins') setWallet(await call('/api/admin/wallet'));
      if (t === 'review') setReview(await call('/api/admin/review'));
      if (t === 'chatlog') { const c = (await call(`/api/admin/chatlog?player=${encodeURIComponent(clPlayer)}&word=${encodeURIComponent(clWord)}&where=${encodeURIComponent(clWhere)}`)) as { rows: typeof clRows; kept: number; since: number }; setClRows(c.rows); setClInfo({ kept: c.kept, since: c.since }); }
      if (t === 'announce') setAnn(await call('/api/admin/announce'));
      if (t === 'chat') { const c = (await call('/api/admin/chat')) as { rows: ChatRow[]; open?: { from: number; until: number } | null }; setChatRows(c.rows); setChatOpen(c.open ?? null); }
      if (t === 'muted') setMutes(((await call('/api/admin/muted')) as { rows: MuteRow[] }).rows);
      if (t === 'addrs') setAddrs(((await call('/api/admin/allips')) as { rows: PlayerAddr[] }).rows);
      if (t === 'ips') setIps(((await call('/api/admin/ips')) as { rows: IpGroup[] }).rows);
      if (t === 'suspended') setBans(((await call('/api/admin/bans')) as { rows: BanRow[] }).rows);
      setAuthed(true);
    } catch (e) { setErr((e as Error).message); if (!authed) setAuthed(false); }
    setBusy(false);
  }, [call, tab, q, authed, guests]);

  const openProfile = async (id: string) => {
    setErr(''); setProf(null); setTab('profile'); setBusy(true);
    try { setProf((await call(`/api/admin/player?id=${encodeURIComponent(id)}`)) as Prof); } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const nameLink = (id: string, name: string) => <button onClick={() => void openProfile(id)} style={{ background: 'none', border: 0, padding: 0, color: '#ffd76a', font: 'inherit', fontWeight: 700, textDecoration: 'underline', cursor: 'pointer' }}>{name}</button>;

  const act = async (path: string, body: unknown, done: string) => {
    setErr(''); setMsg('');
    try { await call(path, body); setMsg(done); await refresh(); } catch (e) { setErr((e as Error).message); }
  };
  const [gift, setGift] = useState('');
  const go = (t: Tab) => { setTab(t); setMsg(''); void refresh(t); };
  const download = async () => {
    const r = await fetch('/api/admin/users?format=csv', { headers: { 'x-admin-key': key.trim() }, cache: 'no-store' });
    if (!r.ok) { setErr('Could not download.'); return; }
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement('a'); a.href = url; a.download = 'spade-haven-players.csv'; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };
  const backup = async () => {
    setErr(''); setMsg('');
    const r = await fetch('/api/admin/backup', { headers: { 'x-admin-key': key.trim() }, cache: 'no-store' });
    if (!r.ok) { setErr('Could not download the backup.'); return; }
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement('a'); a.href = url; a.download = `spade-haven-backup-${new Date().toISOString().slice(0, 10)}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    setMsg('Backup downloaded. It holds private account data, so keep the file somewhere safe.');
  };
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return data ? data.rows.filter((r) => !s || r.email.toLowerCase().includes(s) || r.name.toLowerCase().includes(s)) : [];
  }, [data, q]);

  const actions = (r: { id: string; name: string; banned: boolean; muted?: boolean }) => (
    <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {r.banned
        ? <button className="pill small-pill" onClick={() => void act('/api/admin/unban', { id: r.id }, `${r.name} can play again.`)}>Let back in</button>
        : <Confirm label="Suspend" danger onGo={() => void act('/api/admin/ban', { id: r.id, reason }, `${r.name} is suspended.`)} />}
      {r.muted
        ? <button className="pill small-pill" onClick={() => void act('/api/admin/unmute', { id: r.id }, `${r.name} has their chat back.`)}>Give chat back</button>
        : <Confirm label="Turn off chat" onGo={() => void act('/api/admin/mute', { id: r.id, reason }, `${r.name}'s chat is turned off.`)} />}
      <Confirm label={`Give ${Number(gift) > 0 ? Number(gift).toLocaleString('en-US') : ''} coins`.replace('  ', ' ')} onGo={() => { if (!(Number(gift) >= 1)) { setErr('Type the gift amount first.'); return; } void act('/api/admin/gift', { id: r.id, coins: Number(gift) }, `${r.name} will get ${Number(gift).toLocaleString('en-US')} coins the next time they open the game.`); }} />
      <Confirm label="Give 1 day of typing chat" onGo={() => void act('/api/admin/chatday', { id: r.id, days: 1 }, `${r.name} can type their own chat messages for one day.`)} />
      <Confirm label="Wipe winnings" onGo={() => void act('/api/admin/wipe', { id: r.id }, `${r.name} was taken off the leaderboards.`)} />
    </span>
  );
  const reasonBox = (
    <p><input style={{ ...input, width: 200, marginRight: 8 }} value={gift} inputMode="numeric" maxLength={9} onChange={(e) => setGift(e.target.value.replace(/\D/g, ''))} placeholder="Gift amount (coins)" /><input style={{ ...input, width: '100%', maxWidth: 420 }} value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} placeholder="Reason when suspending (only you see it)" /></p>
  );

  return (
    <div className="legal-page">
      <header className="legal-top"><a href="/" className="legal-brand">♠ Spade Haven · Owner</a></header>
      <article className="legal-body" style={{ maxWidth: 980 }}>
        <h1>Owner tools</h1>
        {!authed ? (
          <form onSubmit={(e) => { e.preventDefault(); if (key.trim()) void refresh('players'); }}>
            <p>Enter your owner key (the ADMIN_KEY you set in Render).</p>
            <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Owner key" style={{ ...input, padding: '10px 12px', width: '100%', maxWidth: 360 }} />
            <p><button type="submit" disabled={busy || !key.trim()} className="pill gold small-pill">{busy ? 'Checking…' : 'Open'}</button></p>
            {err && <p style={{ color: '#ff8a8a' }}>{err}</p>}
          </form>
        ) : (
          <>
            <p style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {([['players', 'Players'], ['find', 'Find a player'], ['reports', `Reports${reports.length ? ` (${reports.length})` : ''}`], ['review', 'Review'], ['chat', 'Chat on'], ['muted', 'Chat off'], ['addrs', 'Player addresses'], ['ips', 'Shared addresses'], ['suspended', 'Suspended'], ['stats', 'Stats'], ['coins', 'Coins'], ['announce', 'Email everyone'], ['chatlog', 'Chat log']] as [Tab, string][]).map(([t, l]) => (
                <button key={t} className={`pill small-pill ${tab === t ? 'gold' : ''}`} onClick={() => go(t)}>{l}</button>
              ))}
              <button className="pill small-pill" onClick={() => void refresh()}>Refresh</button>
              <button className="pill small-pill" onClick={() => void backup()}>Download backup</button>
            </p>
            {err && <p style={{ color: '#ff8a8a' }}>{err}</p>}
            {msg && <p style={{ color: '#7dffb0' }}>{msg}</p>}

            {tab === 'coins' && wallet && (
              <>
                <p>Server-side coins are <b style={{ color: wallet.on ? '#7dffb0' : '#ffd166' }}>{wallet.on ? 'ON' : 'OFF'}</b>. {wallet.on
                  ? 'The server holds every player\'s coins: bets are taken when they sit down, prizes are paid when the game ends, and free coins are checked against fixed limits.'
                  : 'Coins are still kept on each player\'s phone. Turning this on makes the server keep them, so nobody can change their own balance. Everyone starts from the balance saved in their account (listed below). Games against the computer then become practice (no coins won or lost).'}</p>
                <p><Confirm danger={!wallet.on} label={wallet.on ? 'Turn OFF server-side coins' : 'Turn ON server-side coins'} onGo={() => void act('/api/admin/wallet', { on: !wallet.on }, wallet.on ? 'Server-side coins are off.' : 'Server-side coins are on.')} /></p>
                <h3>Balances saved in accounts: {wallet.saved.players.toLocaleString('en-US')} players, {wallet.saved.total.toLocaleString('en-US')} coins in all</h3>
                <p style={{ opacity: 0.8 }}>These are what wallets start from. Check the biggest ones look right before turning on.</p>
                <table style={{ borderCollapse: 'collapse', width: '100%' }}><thead><tr><th style={th}>Player</th><th style={th}>Sign-in</th><th style={th}>Coins</th></tr></thead><tbody>
                  {wallet.saved.top.map((r) => <tr key={r.id}><td style={td}>{r.name}</td><td style={td}>{KIND[r.kind] ?? r.kind}</td><td style={td}>{r.coins.toLocaleString('en-US')}</td></tr>)}
                </tbody></table>
                {wallet.live.players > 0 && <>
                  <h3>Live wallets: {wallet.live.players.toLocaleString('en-US')} players, {wallet.live.total.toLocaleString('en-US')} coins in all</h3>
                  <table style={{ borderCollapse: 'collapse', width: '100%' }}><thead><tr><th style={th}>Player</th><th style={th}>Coins</th></tr></thead><tbody>
                    {wallet.live.top.map((r) => <tr key={r.id}><td style={td}>{r.name}</td><td style={td}>{r.coins.toLocaleString('en-US')}</td></tr>)}
                  </tbody></table>
                </>}
              </>
            )}
            {tab === 'stats' && stats && (() => {
              const sum = (k: string) => stats.days.reduce((a, d) => a + (d.events[k] ?? 0), 0);
              const rate = (a: string, b: string) => (sum(b) ? `${Math.round((sum(a) / sum(b)) * 100)}%` : '–');
              const e = (d: Stats['days'][number], k: string) => d.events[k] ?? 0;
              return (<>
                <p>Last 14 days (UTC). Tutorial: {sum('tutorial_start')} started of {sum('tutorial_shown')} shown ({rate('tutorial_start', 'tutorial_shown')}), {sum('tutorial_done')} finished ({rate('tutorial_done', 'tutorial_start')} of those who started), {sum('tutorial_skip')} skipped. Rematch: {sum('rematch_request')} asked, {sum('rematch_start')} started. Table links opened: {sum('table_link_open')} · invite links opened: {sum('invite_link_open')}.</p>
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ borderCollapse: 'collapse', fontSize: 14 }}>
                    <thead><tr>{['Day', 'Active', 'New', 'Opens', 'Games', 'Online', 'Tut shown', 'Tut start', 'Tut done', 'Tut skip', 'Rematch ask', 'Rematch go', 'Table link', 'Invite link', 'Shared', 'Gift', 'Mission', 'Review'].map((h) => <th key={h} style={th}>{h}</th>)}</tr></thead>
                    <tbody>{stats.days.map((d) => (
                      <tr key={d.day} style={{ borderTop: '1px solid #2b3178' }}>
                        {[d.day, d.active, e(d, 'new_player'), e(d, 'app_open'), e(d, 'game_start'), e(d, 'game_online'), e(d, 'tutorial_shown'), e(d, 'tutorial_start'), e(d, 'tutorial_done'), e(d, 'tutorial_skip'), e(d, 'rematch_request'), e(d, 'rematch_start'), e(d, 'table_link_open'), e(d, 'invite_link_open'), e(d, 'table_invite_share'), e(d, 'daily_gift'), e(d, 'mission_claim'), e(d, 'hand_review_open')].map((v, i) => <td key={i} style={td}>{v}</td>)}
                      </tr>))}</tbody>
                  </table>
                </div>
                <h3>Players who came back</h3>
                <p>Of the new players on each day, how many played again 1 day later (D1) and 7 days later (D7). A dash means it is too soon to know.</p>
                <table style={{ borderCollapse: 'collapse', fontSize: 14 }}>
                  <thead><tr>{['Signup day', 'New players', 'D1', 'D7'].map((h) => <th key={h} style={th}>{h}</th>)}</tr></thead>
                  <tbody>{stats.cohort.map((c) => <tr key={c.day} style={{ borderTop: '1px solid #2b3178' }}><td style={td}>{c.day}</td><td style={td}>{c.size}</td><td style={td}>{pct(c.d1)}</td><td style={td}>{pct(c.d7)}</td></tr>)}</tbody>
                </table>
                <p style={{ opacity: 0.7 }}>{stats.note} Counting began when this was switched on, so early numbers are small.</p>
              </>);
            })()}

            {tab === 'players' && data && (<>
              <p>{data.withEmail} players with an email · {data.total} accounts in all ({Object.entries(data.byKind).map(([k, n]) => `${KIND[k] ?? k}: ${n}`).join(' · ')}). Guests have no email.</p>
              <p style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                <input style={{ ...input, minWidth: 220 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or email" />
                <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={guests} onChange={(e) => { setGuests(e.target.checked); void refresh('players', q, e.target.checked); }} /> Show guests too</label>
                <button className="pill gold small-pill" onClick={() => void download()}>Download spreadsheet (CSV)</button>
              </p>
              <div style={{ overflowX: 'auto' }}><table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 15 }}>
                <thead><tr style={{ borderBottom: '2px solid #6f7bd6' }}><th style={th}>Name</th><th style={th}>Email</th><th style={th}>Sign-in</th><th style={th}>Joined</th><th style={th}>Last saved</th><th style={th}></th></tr></thead>
                <tbody>{shown.map((r) => (
                  <tr key={r.id} style={{ borderBottom: '1px solid rgba(255,255,255,.12)' }}><td style={td}>{nameLink(r.id, r.name)}{r.banned ? ' 🚫' : ''}{r.muted ? ' 🔇' : ''}</td><td style={td}>{r.email || '—'}</td><td style={td}>{KIND[r.kind] ?? r.kind}</td><td style={{ ...td, whiteSpace: 'nowrap' }}>{date(r.joined)}</td><td style={{ ...td, whiteSpace: 'nowrap' }}>{date(r.lastSaved)}</td><td style={td}>{actions(r)}</td></tr>
                ))}</tbody></table></div>
            </>)}

            {tab === 'find' && (<>
              <p>Search any player by name, email or the start of their ID (guests too).</p>
              {reasonBox}
              <form style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }} onSubmit={(e) => { e.preventDefault(); void refresh('find', q); }}>
                <input style={{ ...input, minWidth: 240 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name or email (2+ letters)" />
                <button type="submit" className="pill gold small-pill">Search</button>
              </form>
              <div style={{ overflowX: 'auto' }}><table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 15, marginTop: 10 }}>
                <tbody>{found.map((r) => (
                  <tr key={r.id} style={{ borderBottom: '1px solid rgba(255,255,255,.12)' }}><td style={td}>{nameLink(r.id, r.name)}{r.banned ? ' 🚫' : ''}{r.muted ? ' 🔇' : ''}</td><td style={td}>{r.email || '—'}</td><td style={td}>{KIND[r.kind] ?? r.kind}</td><td style={td}>{actions(r)}</td></tr>
                ))}</tbody></table></div>
            </>)}

            {tab === 'reports' && (<>
              <p>Reports from players. “Suspend” keeps the person out of the game; “Wipe winnings” takes them off the Weekly Rankings and Haven’s Fame boards.</p>
              {reasonBox}
              {reports.length === 0 && <p style={{ opacity: .7 }}>No reports.</p>}
              <div style={{ overflowX: 'auto' }}><table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 15 }}>
                <tbody>{reports.map((r) => (
                  <tr key={r.n} style={{ borderBottom: '1px solid rgba(255,255,255,.12)' }}>
                    <td style={td}>{nameLink(r.targetId, r.targetName)}{r.targetBanned ? ' 🚫' : ''}<br /><small style={{ opacity: .7 }}>reported by {r.byName} · {date(r.at)}</small></td>
                    <td style={td}>{r.reason}{r.note ? <><br /><i>“{r.note}”</i></> : null}</td>
                    <td style={td}><span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {actions({ id: r.targetId, name: r.targetName, banned: r.targetBanned, muted: r.targetMuted })}
                      <button className="pill small-pill" onClick={() => void act('/api/admin/reports/dismiss', { n: r.n }, 'Report dismissed.')}>Dismiss</button>
                    </span></td></tr>
                ))}</tbody></table></div>
            </>)}

            {tab === 'review' && (<>
              <p>Accounts whose numbers look unusual. This list only <b>points</b> at them: a flag is a reason to look closer, never proof, and nothing here suspends or wipes anyone by itself. Use the buttons only after you have checked.</p>
              {review && <p style={{ opacity: .8, fontSize: 14 }}>Week of {review.week} · the typical player with winnings has {review.typical.toLocaleString('en-US')} this week. Where a flag mentions “browser-reported” wins, the record starts {date(review.auditSince)}; earlier winnings cannot be sorted by where they came from.</p>}
              {reasonBox}
              {review && review.rows.length === 0 && <p style={{ opacity: .7 }}>Nothing unusual right now.</p>}
              <div style={{ overflowX: 'auto' }}><table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 15 }}>
                <tbody>{(review?.rows ?? []).map((r) => (
                  <tr key={r.id} style={{ borderBottom: '1px solid rgba(255,255,255,.12)' }}>
                    <td style={td}>{nameLink(r.id, r.name)}{r.banned ? ' 🚫' : ''}{r.muted ? ' 🔇' : ''}<br /><small style={{ opacity: .7 }}>{KIND[r.kind] ?? r.kind}{r.email ? ` · ${r.email}` : ''}</small></td>
                    <td style={td}>This week {r.week.toLocaleString('en-US')}<br /><small style={{ opacity: .7 }}>all-time {r.allTime.toLocaleString('en-US')}</small></td>
                    <td style={td}>{r.signals.map((x, i) => <div key={i} style={{ marginBottom: 4 }}>⚑ {x.text}</div>)}</td>
                    <td style={td}>{actions({ id: r.id, name: r.name, banned: r.banned, muted: r.muted })}</td></tr>
                ))}</tbody></table></div>
            </>)}

            {tab === 'chat' && (<>
              <p><b>Typing chat for everyone:</b> {chatOpen ? (chatOpen.from > Date.now() ? `scheduled: ${date(chatOpen.from)} to ${date(chatOpen.until)}` : `OPEN until ${date(chatOpen.until)}`) : 'closed (only Chat Pass and VIP can type)'}</p>
              <p style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                From <input type="datetime-local" style={input} value={openFrom} onChange={(e) => setOpenFrom(e.target.value)} /> to <input type="datetime-local" style={input} value={openTo} onChange={(e) => setOpenTo(e.target.value)} />
                <Confirm label="Schedule it" onGo={() => { const f = new Date(openFrom).getTime(), u = new Date(openTo).getTime(); if (!f || !u) { setErr('Pick both times first.'); return; } void act('/api/admin/chatopen', { from: f, until: u }, 'Saved. Typing chat opens for everyone at the start time and closes itself at the end time. Players see it the next time they open or refresh the game.'); }} />
                <Confirm label="Clear lobby chat" onGo={() => void act('/api/admin/clearchat', {}, 'The lobby chat was cleared for everyone.')} />
                {chatOpen && <Confirm label="Cancel / close now" danger onGo={() => void act('/api/admin/chatopen', { until: 0 }, 'Typing chat for everyone is closed.')} />}
              </p>
              <p>Everyone whose chat is on right now: a Chat Pass (bought or free invite days), VIP Club (which includes chat), or both. {chatRows.length} {chatRows.length === 1 ? 'player' : 'players'}.</p>
              {chatRows.length === 0 && <p style={{ opacity: .7 }}>No one has chat switched on right now.</p>}
              <div style={{ overflowX: 'auto' }}><table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 15 }}>
                <thead><tr>{['Player', 'Chat Pass until', 'VIP until', 'Bought'].map((h) => <th key={h} style={th}>{h}</th>)}</tr></thead>
                <tbody>{chatRows.map((r) => (
                  <tr key={r.id} style={{ borderBottom: '1px solid rgba(255,255,255,.12)' }}>
                    <td style={td}><b>{r.name}</b><br /><small style={{ opacity: .7 }}>{KIND[r.kind] ?? r.kind}{r.email ? ` · ${r.email}` : ''} · {r.id}</small></td>
                    <td style={td}>{r.pass ? (r.passUntil === -1 ? 'Lifetime' : date(r.passUntil)) : '—'}</td>
                    <td style={td}>{r.vip ? (r.vipUntil === -1 ? 'Lifetime' : date(r.vipUntil)) : '—'}</td>
                    <td style={td}>{r.paid ? 'Yes' : 'Free'}</td></tr>
                ))}</tbody></table></div>
            </>)}

            {tab === 'chatlog' && (<>
              <p>Typed messages from the lobby and from tables (quick phrases and emoji are not kept), newest first. Kept for 14 days, up to 4,000 lines. Now holding <b>{clInfo.kept}</b> lines{clInfo.since ? `, the oldest from ${date(clInfo.since)}` : ''}. "hidden" means the filter starred it out for players. Private: use it only to look into a complaint.</p>
              <p style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <input style={{ ...input, width: 170 }} value={clPlayer} onChange={(e) => setClPlayer(e.target.value)} placeholder="Player name" />
                <input style={{ ...input, width: 170 }} value={clWord} onChange={(e) => setClWord(e.target.value)} placeholder="Word in message" />
                <input style={{ ...input, width: 170 }} value={clWhere} onChange={(e) => setClWhere(e.target.value)} placeholder="lobby or table code" />
                <button className="pill small-pill" onClick={() => void refresh('chatlog')}>Search</button>
              </p>
              <div style={{ overflowX: 'auto' }}>
                <table style={{ borderCollapse: 'collapse', width: '100%' }}>
                  <thead><tr><th style={th}>When</th><th style={th}>Player</th><th style={th}>Where</th><th style={th}>Message</th></tr></thead>
                  <tbody>{clRows.map((l, i) => (
                    <tr key={i} style={{ borderTop: '1px solid #2a2f6a' }}>
                      <td style={td}>{date(l.at)}</td><td style={td}>{nameLink(l.id, l.name)}</td><td style={td}>{l.where}</td><td style={td}>{l.text}{l.hid ? ' (hidden)' : ''}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              {clRows.length === 0 && <p className="muted">Nothing found. Tap Search, or loosen the filters.</p>}
            </>)}

            {tab === 'announce' && (<>
              {!ann ? <p>Loading…</p> : (<>
                <p>Each player gets their <b>own separate email</b> from Spade Haven, signed "Spade Haven Team", with a link to stop announcements. Nobody sees anyone else's address. Players with an email on file who have not unsubscribed: <b>{ann.recipients}</b>.</p>
                {!ann.mailReady && <p style={{ color: '#ffb3b3' }}>Email is not set up on the server, so nothing can be sent.</p>}
                {ann.status.total > 0 && <p>Last send: "{ann.status.subject}" — {ann.status.sent} sent, {ann.status.failed} failed, of {ann.status.total}{ann.status.running ? ' (still sending…)' : ''}. <button className="pill small-pill" onClick={() => void refresh('announce')}>Refresh</button></p>}
                <p><input style={{ ...input, width: '100%', maxWidth: 520 }} value={annSubject} maxLength={120} onChange={(e) => setAnnSubject(e.target.value)} placeholder="Subject" /></p>
                <p><textarea style={{ ...input, width: '100%', maxWidth: 520, height: 260 }} value={annBody} maxLength={3500} onChange={(e) => setAnnBody(e.target.value)} placeholder="Message" /></p>
                <p style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <input style={{ ...input, width: 240 }} type="email" value={annTest} onChange={(e) => setAnnTest(e.target.value)} placeholder="Your own email, for a test" />
                  <Confirm label="Send a test to this address" onGo={() => { if (!annTest) { setErr('Type your own email address for the test first.'); return; } void act('/api/admin/announce', { subject: annSubject, body: annBody, testTo: annTest }, `Test sent to ${annTest}. Check that inbox (and spam).`); }} />
                </p>
                <p><Confirm label={`Send to ${ann.recipients} players`} danger onGo={() => void act('/api/admin/announce', { subject: annSubject, body: annBody, confirmCount: ann.recipients }, 'Sending has started, one email at a time. Tap Refresh to see progress.')} /></p>
              </>)}
            </>)}

            {tab === 'muted' && (<>
              <p>Players whose chat is turned off. They can still play. The game also does this automatically after repeated foul language: first two warnings, then a mute of 10 minutes, then an hour, then a day, and the chat comes back on its own when the time is up.</p>
              {mutes.length === 0 && <p style={{ opacity: .7 }}>Nobody's chat is turned off.</p>}
              <div style={{ overflowX: 'auto' }}><table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 15 }}>
                <tbody>{mutes.map((m) => (
                  <tr key={m.id} style={{ borderBottom: '1px solid rgba(255,255,255,.12)' }}><td style={td}><b>{m.name}</b>{m.auto ? <><br /><small style={{ opacity: .7 }}>automatic</small></> : null}{m.until ? <><br /><small style={{ opacity: .7 }}>back on {new Date(m.until).toLocaleString()}</small></> : null}</td><td style={td}>{m.reason || '—'}</td><td style={{ ...td, whiteSpace: 'nowrap' }}>{date(m.at)}</td>
                    <td style={td}><button className="pill small-pill" onClick={() => void act('/api/admin/unmute', { id: m.id }, `${m.name} has their chat back.`)}>Give chat back</button></td></tr>
                ))}</tbody></table></div>
            </>)}

            {tab === 'profile' && (<>
              {!prof && !busy && !err && <p style={{ opacity: .7 }}>Tap a player's name anywhere in these tabs to see their whole picture here.</p>}
              {prof && (<>
                <h3 style={{ marginBottom: 4 }}>{prof.name}{prof.ban ? ' 🚫 suspended' : ''}{prof.mute ? ' 🔇 chat off' : ''}</h3>
                <p style={{ marginTop: 0, opacity: .85 }}>
                  {KIND[prof.kind] ?? prof.kind}{prof.email ? ` · ${prof.email}` : ''} · joined {prof.joined ? new Date(prof.joined).toLocaleDateString() : '—'} · last saved {prof.lastSaved ? new Date(prof.lastSaved).toLocaleString() : '—'}<br />
                  Games played: <b>{prof.played.toLocaleString('en-US')}</b> · won: <b>{prof.won.toLocaleString('en-US')}</b> · reports made by them: <b>{prof.reportsMade}</b>
                </p>
                {reasonBox}
                <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>{actions({ id: prof.id, name: prof.name, banned: !!prof.ban, muted: !!prof.mute })}</span>
                {prof.ban && <p><b>Suspended</b> {date(prof.ban.at)}: {prof.ban.reason || 'no reason written'}</p>}
                {prof.mute && <p><b>Chat off</b> {date(prof.mute.at)}{prof.mute.auto ? ' (automatic)' : ''}: {prof.mute.reason || 'no reason written'}{prof.mute.until ? ` · back on ${new Date(prof.mute.until).toLocaleString()}` : ''}</p>}
                <h4>Addresses</h4>
                {prof.ips.length === 0 ? <p style={{ opacity: .7 }}>None recorded in the last 30 days.</p> : prof.ips.map((x) => <div key={x.ip}><code>{x.ip}</code>{x.place ? <> · <b>{x.place}</b></> : null} <small style={{ opacity: .7 }}>last seen {new Date(x.at).toLocaleString()}</small></div>)}
                <h4>Reports against them ({prof.reportsAgainst.length})</h4>
                {prof.reportsAgainst.length === 0 ? <p style={{ opacity: .7 }}>None.</p> : prof.reportsAgainst.map((r) => <div key={r.n} style={{ marginBottom: 6 }}><small style={{ opacity: .7 }}>{date(r.at)} · by {r.byName}</small><br />{r.reason}{r.note ? <i> “{r.note}”</i> : null}</div>)}
                <h4>Latest typed chat ({prof.chat.length})</h4>
                {prof.chat.length === 0 ? <p style={{ opacity: .7 }}>No typed chat in the last 14 days.</p> : prof.chat.map((l, i) => <div key={i}><small style={{ opacity: .7 }}>{date(l.at)} · {l.where}</small> {l.text}{l.hid ? ' (hidden)' : ''}</div>)}
              </>)}
            </>)}

            {tab === 'addrs' && (<>
              <p>The internet address (IP) each player connected from and the place it belongs to: city, state and country when known (approximate: it shows where the internet provider is, and phone networks and VPNs can show a different place), newest players first, kept for the last 30 days. For your eyes only: please do not share this list. It is here to help you spot the same person on several accounts or a suspended person coming back.</p>
              {addrs.length === 0 && <p style={{ opacity: .7 }}>No addresses recorded yet.</p>}
              <div style={{ overflowX: 'auto' }}><table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 15 }}>
                <tbody>{addrs.map((r) => (
                  <tr key={r.id} style={{ borderBottom: '1px solid rgba(255,255,255,.12)', background: r.banned ? 'rgba(255,90,90,.12)' : undefined }}>
                    <td style={td}>{nameLink(r.id, r.name)}{r.banned ? ' (suspended)' : ''}</td>
                    <td style={td}>{r.ips.map((x) => <div key={x.ip}><code>{x.ip}</code>{x.place ? <> · <b>{x.place}</b></> : null} <small style={{ opacity: .7 }}>last seen {new Date(x.at).toLocaleString()}</small></div>)}</td></tr>
                ))}</tbody></table></div>
            </>)}

            {tab === 'ips' && (<>
              <p>Accounts that connected from the same internet address in the last 30 days. Families and roommates share an address and may play together, so this is only a list to look at: nobody is blocked or kept apart because of it. It is most useful when a suspended person's address shows up next to a new account. Addresses are kept for 30 days and shown only here.</p>
              {ips.length === 0 && <p style={{ opacity: .7 }}>No two accounts share an address right now.</p>}
              <div style={{ overflowX: 'auto' }}><table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 15 }}>
                <tbody>{ips.map((g) => (
                  <tr key={g.ip} style={{ borderBottom: '1px solid rgba(255,255,255,.12)', background: g.accounts.some((a) => a.banned) ? 'rgba(255,90,90,.12)' : undefined }}>
                    <td style={td}><small style={{ opacity: .7 }}>{g.ip}</small>{g.place ? <><br /><b>{g.place}</b></> : null}{g.accounts.some((a) => a.banned) ? <><br /><b style={{ color: '#ff8a8a' }}>includes a suspended account</b></> : null}</td>
                    <td style={td}>{g.accounts.map((a) => <div key={a.id}>{nameLink(a.id, a.name)}{a.banned ? ' (suspended)' : a.muted ? ' (chat off)' : ''} <small style={{ opacity: .7 }}>last seen {new Date(a.last).toLocaleDateString()}</small></div>)}</td></tr>
                ))}</tbody></table></div>
            </>)}

            {tab === 'suspended' && (<>
              {bans.length === 0 && <p style={{ opacity: .7 }}>Nobody is suspended.</p>}
              <div style={{ overflowX: 'auto' }}><table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 15 }}>
                <tbody>{bans.map((b) => (
                  <tr key={b.id} style={{ borderBottom: '1px solid rgba(255,255,255,.12)' }}><td style={td}><b>{b.name}</b>{b.email ? <><br /><small style={{ opacity: .7 }}>{b.email}</small></> : null}</td><td style={td}>{b.reason || '—'}</td><td style={{ ...td, whiteSpace: 'nowrap' }}>{date(b.at)}</td>
                    <td style={td}><button className="pill small-pill" onClick={() => void act('/api/admin/unban', { id: b.id }, `${b.name} can play again.`)}>Let back in</button></td></tr>
                ))}</tbody></table></div>
            </>)}
            <p style={{ opacity: .7, fontSize: 14, marginTop: 24 }}>Private: use these details only to run the game and support players. Don’t share them.</p>
          </>
        )}
      </article>
    </div>
  );
}
