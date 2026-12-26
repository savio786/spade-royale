// Lite mode (2026-12-26): older phones (the owner's iPhone X, iOS 16) have little graphics memory, and Safari closes a page
// that uses too much ("A problem repeatedly occurred"). Lite mode switches off the purely decorative effects — the
// lobby's glowing background and sparkles, the flying crow, card flights, looping glows — and keeps the game the same.
// On automatically for iPhones/iPads on iOS 16 or older and devices that report 4 GB of memory or less; Settings can change it.
const KEY = 'crowsLite';
export type LiteChoice = 'auto' | 'on' | 'off';
export function liteChoice(): LiteChoice { try { const v = localStorage.getItem(KEY); return v === 'on' || v === 'off' ? v : 'auto'; } catch { return 'auto'; } }
export function liteAuto(): boolean {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const v = /OS (\d+)_\d+/.exec(ua);
  const mem = (navigator as unknown as { deviceMemory?: number }).deviceMemory;
  return (ios && (!v || Number(v[1]) <= 16)) || (typeof mem === 'number' && mem <= 4);
}
export const liteOn = () => { const c = liteChoice(); return c === 'on' || (c === 'auto' && liteAuto()); };
export function applyLite() { document.body.classList.toggle('crows-lite', liteOn()); }
export function setLite(c: LiteChoice) { try { localStorage.setItem(KEY, c); } catch { /* fine */ } applyLite(); window.dispatchEvent(new Event('crowslite')); }
