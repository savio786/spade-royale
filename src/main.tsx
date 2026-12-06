import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { initLang } from './lib/i18n';
import '@fontsource/bebas-neue/latin-400.css';
import '@fontsource/lobster/latin-400.css';
import '@fontsource/rubik/latin-400.css';
import '@fontsource/rubik/latin-500.css';
import '@fontsource/rubik/latin-700.css';
import '@fontsource/rubik/latin-800.css';
import './styles.css';

void initLang().then(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
});

// Offline support + installability (Windows / macOS / iPadOS / Android browsers)
// (The Crows Haven site has no game server — VITE_OFFLINE=1 — but still installs and works offline, so it registers too.)
if ('serviceWorker' in navigator && import.meta.env.PROD && (import.meta.env.VITE_OFFLINE !== '1' || import.meta.env.VITE_CROWS === '1') && location.protocol.startsWith('http')) {
  // Crows Haven's worker (crows-sw.js) is Spade Haven's sw.js plus notifications; Spade Haven still registers sw.js
  navigator.serviceWorker.register(import.meta.env.VITE_CROWS === '1' ? './crows-sw.js' : './sw.js').catch(() => {}); // registered right away so app stores (PWABuilder) detect it
}

import { freshReload } from './lib/update';
import { startHealth } from './lib/health';
startHealth();

// Auto-update: when a new version is deployed, reload so players get it — but never in the middle of a game.
// A phone with a slow connection can be handed its saved copy again and again, so the update clears that copy first
// (and gives up after two tries in one visit, so a problem can never turn into a reload loop).
if (import.meta.env.PROD && location.protocol.startsWith('http')) {
  const bundle = (html: string) => html.match(/assets\/index-[\w-]+\.js/)?.[0];
  const mine = bundle(document.documentElement.innerHTML);
  let newer = false;
  const tries = () => { try { return Number(sessionStorage.getItem('sh-upd') || 0); } catch { return 0; } };
  const setTries = (n: number) => { try { if (n) sessionStorage.setItem('sh-upd', String(n)); else sessionStorage.removeItem('sh-upd'); } catch { /* private mode */ } };
  const check = async () => {
    if (!newer) {
      try { const html = await (await fetch('./index.html', { cache: 'no-store' })).text(); const live = bundle(html); newer = !!(mine && live && live !== mine); } catch { /* offline */ }
    }
    if (!newer) { setTries(0); return; }
    // at a table: wait. The stuck "Connecting to table…" screen is the exception: nothing is being played there, and an old copy may be the reason it is stuck
    if (document.querySelector('.table-screen') && !document.querySelector('.table-screen .connecting')) return;
    if (tries() >= 2) return;
    setTries(tries() + 1);
    void freshReload();
  };
  setTimeout(check, 4_000);   // look right after opening, not only a minute later
  setInterval(check, 60_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void check(); });
}
