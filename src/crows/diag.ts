// Crows Haven crash recorder (2026-12-06): iPhone Safari sometimes closes the game ("A problem repeatedly occurred").
// Safari gives no reason, so while the game runs it keeps the last few notes of what was on screen (screen, phase, hand,
// how many page elements, images and running animations, time playing). Nothing personal: no name, coins or player id.
// If the game didn't close normally last time, those notes are sent to the game server and shown in Settings.
import { crowsServer } from './online';

type Note = { lite?: boolean; t: number; up: number; screen: string; phase?: string; round?: number; cards?: number; trick?: number; online?: boolean; nodes: number; anims: number; imgs: number; vis: string };
export type CrashReport = { at: number; ua: string; screen: string; dpr: number; standalone: boolean; notes: Note[]; background: boolean; version: string };
const LIVE = 'crowsDiagLive', LAST = 'crowsDiagLast';
const started = Date.now();
let state: Partial<Note> = { screen: 'start' };
let notes: Note[] = [];

const save = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full or private */ } };
const load = <T,>(k: string): T | null => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };

/** What the game is showing now (called by the lobby and the table). */
export function diagState(s: Partial<Note>) { state = { ...state, ...s }; }

function note() {
  let anims = 0;
  try { anims = document.getAnimations().length; } catch { /* old browser */ }
  const n: Note = {
    t: Date.now(), up: Math.round((Date.now() - started) / 1000), screen: String(state.screen ?? '?'),
    phase: state.phase, round: state.round, lite: document.body.classList.contains('crows-lite'), cards: state.cards, trick: state.trick, online: state.online,
    nodes: document.getElementsByTagName('*').length, anims, imgs: document.images.length, vis: document.visibilityState,
  };
  notes = [...notes.slice(-29), n];
  save(LIVE, { clean: false, notes });
}

/** Start recording; if the last visit ended in a crash, report it. */
export function startDiag() {
  const prev = load<{ clean: boolean; notes: Note[] }>(LIVE);
  const last = prev?.notes?.[prev.notes.length - 1];
  if (prev && !prev.clean && last && Date.now() - last.t < 10 * 60e3) {
    const report: CrashReport = {
      at: last.t, ua: navigator.userAgent, screen: `${screen.width}x${screen.height}`, dpr: devicePixelRatio,
      standalone: matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true,
      notes: prev.notes.slice(-15), background: last.vis === 'hidden', version: String(import.meta.env.VITE_BUILD_ID ?? document.querySelector('script[type=module]')?.getAttribute('src') ?? ''),
    };
    if (!report.background) save(LAST, report);   // a closed app in the background isn't a crash worth showing
    const base = crowsServer();
    // sent as plain text: Safari refuses the other kind of request when it needs the server's say-so first
    if (base) void fetch(`${base}/diag`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(report) }).catch(() => {});
  }
  note();
  setInterval(note, 3000);
  // closing or leaving the page normally (not a crash)
  addEventListener('pagehide', () => { note(); save(LIVE, { clean: true, notes }); });
  document.addEventListener('visibilitychange', () => { note(); });
}

/** The last crash this device recorded, for Settings. */
export const lastCrash = () => load<CrashReport>(LAST);
export const clearLastCrash = () => { try { localStorage.removeItem(LAST); } catch { /* fine */ } };
