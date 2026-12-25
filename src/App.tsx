import './lib/typing';
import React, { Fragment, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { track } from './lib/track';
import './lib/wallet';
import { captureJoin, captureRef, clearJoin, pendingJoin, syncReferral } from './lib/referral';
import { Landing } from './screens/Landing';
import { Login } from './screens/Login';
import { Lobby } from './screens/Lobby';
import { OnlineLobby } from './screens/OnlineLobby';
import { Table } from './screens/Table';
import { LegalPage } from './screens/Legal';
import { useLang } from './lib/i18n';
import { AdminPage } from './screens/Admin';
import { InstallPage } from './screens/Install';
import { StartRequest, StoreModal } from './screens/modals';
import { afterCheckoutReturn, loadPaymentConfig, store, syncPurchases, useStoreRequest } from './lib/payments';
import { LocalController, RemoteController, TableController } from './lib/controller';
import { cityForBet, profile, useProfile } from './lib/profile';
import { net } from './lib/net';
import { useToasts, toast } from './lib/toast';
import { Coin } from './components/ui';
import { HelpBot } from './components/HelpBot';
import { AddToHome } from './components/AddToHome';
import { helpBot } from './lib/helpbot';
import { pullGuestProgress, startGuestSync } from './lib/guest';

startGuestSync();
import { Capacitor } from '@capacitor/core';
import type { TableSettings } from '../shared/engine';

type Screen = 'lobby' | 'online' | 'table';

interface BIPEvent extends Event { prompt: () => Promise<void> }

// coming back from a PayPal/Stripe payment page (…/?purchase=…): open the game, not the welcome page
if (/[?&]purchase=/.test(window.location.search) && !window.location.hash) history.replaceState(null, '', window.location.pathname + window.location.search + '#play');

// an invite link (…/?ref=CODE): remember who invited this player, then tidy the address bar
captureRef();
captureJoin();
// The installed app is set to reuse its open window, so a link tapped in an email (password reset, table invite) used to just bring that window forward and be ignored. Follow the link instead.
try {
  const lq = (window as unknown as { launchQueue?: { setConsumer: (f: (p: { targetURL?: string }) => void) => void } }).launchQueue;
  lq?.setConsumer((p) => {
    if (!p.targetURL) return;
    const u = new URL(p.targetURL);
    if (u.origin === window.location.origin && u.href !== window.location.href && (u.search || u.hash.length > 1)) window.location.href = u.href;
  });
} catch { /* not an installed app */ }   // a table link (…/?join=CODE): remember the table and open the game

const Tutorial = lazy(() => import('./screens/Tutorial'));   // the 60-second tutorial: its own code chunk, downloaded only for new players

const isAppShell = () => Capacitor.isNativePlatform() || window.matchMedia('(display-mode: standalone)').matches;

function useHashRoute() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => { const h = () => setHash(window.location.hash); window.addEventListener('hashchange', h); return () => window.removeEventListener('hashchange', h); }, []);
  return hash;
}

export default function App() {
  const p = useProfile();
  const lang = useLang();   // a language change redraws everything in the new language
  useEffect(() => { document.body.classList.toggle('calm', p.settings.calm !== false); }, [p.settings.calm]);   // calm is the default (off only when a player turns it off): no pulsing / drifting table colours
  const hash = useHashRoute();
  // a reset link is /?reset=<token> (a redirect keeps the query, but can drop a #hash); the older #/play/reset/<token> form still works for emails already sent
  const resetToken = hash.match(/^#\/play\/reset\/([\w-]{20,60})$/)?.[1] ?? new URLSearchParams(window.location.search).get('reset')?.match(/^[\w-]{20,60}$/)?.[0];
  const inApp = !!resetToken || hash.startsWith('#/play') || hash === '#play' || isAppShell();
  const [screen, setScreen] = useState<Screen>('lobby');
  const [ctl, setCtl] = useState<TableController | null>(null);
  const [tableKey, setTableKey] = useState(0);
  const [lastReq, setLastReq] = useState<StartRequest | null>(null);
  const [bip, setBip] = useState<BIPEvent | null>(null);
  const [tutOpen, setTutOpen] = useState(false);
  const tutChecked = useRef(false);
  const opened = useRef(false);
  useEffect(() => { if (inApp && p.provider && !opened.current) { opened.current = true; track('app_open'); } }, [inApp, p.provider]);   // one count per visit
  // brand-new players (no games yet, tutorial never seen) get the 60-second tutorial once; Settings can replay it
  useEffect(() => {
    if (tutChecked.current || !inApp || !p.provider) return;
    tutChecked.current = true;
    const q = profile.get();
    if (!q.tutorial && q.stats.played === 0 && !pendingJoin()) setTutOpen(true);
  }, [inApp, p.provider]);
  useEffect(() => { const h = () => setTutOpen(true); window.addEventListener('spade-tutorial', h); return () => window.removeEventListener('spade-tutorial', h); }, []);
  const toasts = useToasts();

  useEffect(() => {
    const h = (e: Event) => { e.preventDefault(); setBip(e as BIPEvent); };
    window.addEventListener('beforeinstallprompt', h);
    return () => window.removeEventListener('beforeinstallprompt', h);
  }, []);
  useEffect(() => { if (inApp && p.provider) net.connect(); }, [inApp, p.provider]);
  const [banned, setBanned] = useState<string | null>(null);
  const [chResult, setChResult] = useState<null | { won: boolean; bet: number; paid: number; lost: number }>(null);
  useEffect(() => net.on((m) => { if (m.t === 'challengeResult') setChResult({ won: m.won, bet: m.bet, paid: m.paid, lost: m.lost }); }), []);
  useEffect(() => net.on((m) => { if (m.t === 'notice') toast(m.message); else if (m.t === 'banned') setBanned(m.message); }), []);
  useEffect(() => { if (inApp) void pullGuestProgress(); }, [inApp]);
  useEffect(() => { if (p.provider && net.status === 'online') net.hello(); }, [p.name, p.avatar, p.provider, p.chatUntil, p.vip, p.founder]);
  useEffect(() => {
    if (!inApp) return;
    loadPaymentConfig().then(() => { afterCheckoutReturn(); syncPurchases(); });
    const onFocus = () => { syncPurchases(); void syncReferral(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [inApp]);
  const storeReq = useStoreRequest();
  useEffect(() => { helpBot.close(); }, [inApp]); // landing ↔ game: start with the help chat closed

  const installPrompt = bip ? () => { bip.prompt(); setBip(null); } : null;

  const start = useCallback((r: StartRequest) => {
    if (r.via !== 'joinPrivate' && r.via !== 'watch' && profile.get().coins < r.bet * (r.via === 'challenge' ? 2 : 1)) { store.open({ tab: 'coins', need: r.bet }); return; }
    const settings: TableSettings = { mode: r.mode, bet: r.bet, minPoints: r.minPoints, maxPoints: r.maxPoints, city: cityForBet(r.bet), isPrivate: r.via === 'createPrivate' || (r.via === 'local' && !!r.code) };
    let c: TableController;
    const online = net.status === 'online';
    if (r.via === 'challenge') { if (!online) return; c = new RemoteController({ kind: 'challenge', settings }); }
    else if (r.via === 'quick' && online) c = new RemoteController({ kind: 'quick', settings });
    else if (r.via === 'table' && online && r.tableId) c = new RemoteController({ kind: 'table', tableId: r.tableId, settings });
    else if (r.via === 'watch' && online && r.tableId) c = new RemoteController({ kind: 'watch', tableId: r.tableId, settings });
    else if (r.via === 'createPrivate' && online) c = new RemoteController({ kind: 'createPrivate', settings });
    else if (r.via === 'joinPrivate' && online && r.code) c = new RemoteController({ kind: 'joinPrivate', code: r.code, settings });
    else c = new LocalController(settings);
    setLastReq(r.via === 'joinPrivate' || r.via === 'createPrivate' || r.via === 'challenge' ? null : r);
    setCtl(c);
    setTableKey((k) => k + 1);
    setScreen('table');
  }, []);

  // someone opened a table link: once signed in and online, sit them at that table
  const [netStatus, setNetStatus] = useState(net.status);
  useEffect(() => net.onStatus(setNetStatus), []);
  useEffect(() => {
    const code = pendingJoin();
    if (!code || !inApp || !p.provider || netStatus !== 'online' || ctl) return;
    clearJoin();
    start({ mode: 'partners', bet: 0, minPoints: -100, maxPoints: 100, via: 'joinPrivate', code });
  }, [inApp, p.provider, netStatus, ctl, start]);

  // the install link: play.sedigitaltransformation.com/install (or #install)
  if (hash === '#install' || /^\/install\/?$/.test(window.location.pathname)) return <InstallPage installPrompt={installPrompt} />;
  // plain addresses for Facebook / the stores: /privacy, /terms, /contact, /data-deletion (the #… links keep working)
  const path = window.location.pathname.replace(/\/+$/, '');
  const legal = hash === '#privacy' || path === '/privacy' ? 'privacy'
    : hash === '#terms' || path === '/terms' ? 'terms'
    : hash === '#contact' || path === '/contact' ? 'contact'
    : hash === '#data-deletion' || path === '/data-deletion' ? 'delete' : null;
  if (legal) return <LegalPage page={legal} />;
  // owner-only players list (locked by the ADMIN_KEY secret; not linked from anywhere)
  if (path === '/admin' || hash === '#admin') return <AdminPage />;
  let body;
  if (banned && inApp) body = <Suspended message={banned} />;
  else if (!inApp) body = <Landing onPlay={() => { window.location.hash = '#play'; }} installPrompt={installPrompt} />;
  else if (resetToken) body = <Login resetToken={resetToken} />;
  else if (!p.provider) body = <Login />;
  else if (tutOpen) body = <Suspense fallback={null}><Tutorial onClose={(playNow) => { setTutOpen(false); if (playNow) start({ mode: 'partners', bet: 250, minPoints: -100, maxPoints: 100, via: 'local' }); }} /></Suspense>;
  else if (screen === 'table' && ctl) body = (
    <Table key={tableKey} ctl={ctl}
      onExit={() => { setCtl(null); setScreen('lobby'); }}
      onPlayAgain={() => { setCtl(null); if (lastReq) start(lastReq); else setScreen('lobby'); }}
      onRematch={(code) => start({ mode: 'partners', bet: 0, minPoints: -100, maxPoints: 100, via: 'joinPrivate', code })} />
  );
  else if (screen === 'online') body = <OnlineLobby onBack={() => setScreen('lobby')} onStart={start} />;
  else body = <Lobby onStart={start} onOnlineLobby={() => setScreen('online')} installPrompt={installPrompt} />;

  return (
    <Fragment key={lang}>
      {inApp ? <Stage>{body}{p.provider && screen === 'lobby' && !ctl && <AddToHome installPrompt={installPrompt} />}<HelpBot variant="stage" />{storeReq && <StoreModal key={storeReq.tab + (storeReq.need ?? '')} tab={storeReq.tab} need={storeReq.need} onClose={() => store.close()} />}</Stage> : <>{body}<AddToHome landing installPrompt={installPrompt} /><HelpBot variant="page" /></>}
      {chResult && (
        <div className="ch-result" role="dialog" aria-label="Challenge Play result" onClick={() => setChResult(null)}>
          <div className={`ch-result-card ${chResult.won ? 'won' : 'lost'}`} onClick={(e) => e.stopPropagation()}>
            {chResult.won ? (<>
              <div className="ch-r-title">CHALLENGE WON</div>
              <div className="ch-r-big">+{chResult.paid.toLocaleString('en-US')}</div>
              <div className="ch-r-sub">paid to you ({(chResult.paid - chResult.bet).toLocaleString('en-US')} of it is profit)</div>
            </>) : (<>
              <div className="ch-r-title">Better luck next time</div>
              <div className="ch-r-big">−{chResult.lost.toLocaleString('en-US')}</div>
              <div className="ch-r-sub">Your entry and the same again</div>
            </>)}
            <button onClick={() => setChResult(null)}>CONTINUE</button>
          </div>
        </div>
      )}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => <div key={t.id} className={`toast ${t.kind}`}>{t.kind === 'coins' && <Coin size={18} />} {t.text}</div>)}
      </div>
    </Fragment>
  );
}

/** Shown when the owner has suspended this account. */
function Suspended({ message }: { message: string }) {
  return (
    <div className="screen" style={{ display: 'grid', placeItems: 'center', padding: 40, textAlign: 'center', color: '#fff' }}>
      <div style={{ maxWidth: 560 }}>
        <h1 style={{ fontFamily: 'var(--display)', fontSize: 54, margin: 0 }}>ACCOUNT SUSPENDED</h1>
        <p style={{ fontSize: 24, lineHeight: 1.4 }}>{message}</p>
        <p><a href="/contact" style={{ color: '#9cc4ff', fontSize: 22 }}>Contact support</a></p>
      </div>
    </div>
  );
}

/** Game screens are laid out on a landscape stage that scales to any window, iPad or phone. */
function Stage({ children }: { children: React.ReactNode }) {
  // Phones held upright: turn the whole game sideways so it fills the screen (works even with rotation lock
  // or in in-app browsers like Messenger that stay in portrait). Turn the phone and it reads the right way up.
  const calc = () => {
    const sw = window.innerWidth, sh = window.innerHeight;
    const rotated = sh > sw && Math.min(sw, sh) <= 820;
    const vw = rotated ? sh : sw, vh = rotated ? sw : sh, ar = vw / vh;
    const W = Math.round(Math.min(1360, Math.max(1280, 720 * ar)));  // keep the layout tight so everything stays big on wide screens
    const H = Math.round(Math.min(820, Math.max(720, 1280 / ar)));   // …and on tall screens like iPad
    return { W, H, s: Math.min(vw / W, vh / H), rotated };
  };
  const [d, setD] = useState(calc);
  useEffect(() => {
    // The on-screen keyboard shrinks the window while someone types. Re-fitting the game at that moment makes it jump
    // (or even turn sideways) under their finger, the field loses focus, the keyboard closes… and the form seems frozen.
    // So while a text field has focus the layout is left alone, and it is refitted once they are done.
    const typing = () => { const a = document.activeElement; return !!a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName); };
    let late = 0, pending = false;
    const h = () => { if (typing()) { pending = true; return; } pending = false; setD(calc()); };
    const turned = () => { clearTimeout(late); late = window.setTimeout(() => { pending = false; setD(calc()); }, 350); };   // rotating the device always refits
    const done = () => { if (!pending) return; clearTimeout(late); late = window.setTimeout(() => { if (!typing()) { pending = false; setD(calc()); } }, 300); };
    window.addEventListener('resize', h); window.addEventListener('orientationchange', turned); document.addEventListener('focusout', done);
    return () => { clearTimeout(late); window.removeEventListener('resize', h); window.removeEventListener('orientationchange', turned); document.removeEventListener('focusout', done); };
  }, []);
  useEffect(() => { document.body.classList.toggle('rotated', d.rotated); }, [d.rotated]);
  // A phone (short side of the window 500px or less): sign-in forms, pop-ups and links are drawn larger so they are easy to tap
  const phone = Math.min(window.innerWidth, window.innerHeight) <= 500;
  useEffect(() => { document.body.classList.toggle('phone', phone); }, [phone]);
  // iPhones (and iPads) get their own card sizes and lighter card animation
  useEffect(() => { const ua = navigator.userAgent; document.body.classList.toggle('ios', /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)); }, []);
  return (
    <div className="stage-outer felt-bg">
      <div className="stage" style={{ width: d.W, height: d.H, transform: `translate(-50%, -50%)${d.rotated ? ' rotate(90deg)' : ''} scale(${d.s})` }}>{children}</div>
    </div>
  );
}

