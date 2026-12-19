// The owner's free typing-chat weekend: the server tells every device about it in `welcome` (from/until, ms epoch).
import { useEffect, useState } from 'react';
import { net } from './net';
import { profile } from './profile';

let win: { from: number; until: number } | null = null;
const subs = new Set<() => void>();
net.on((m) => {
  if (m.t !== 'welcome') return;
  win = m.typing ?? null; subs.forEach((f) => f());
  // the server knows who may type (Chat Pass, VIP, the open weekend): trust it, so every kind of device agrees
  const u = m.chatUntil ?? 0;
  if (u && profile.get().chatUntil !== u && (u === -1 || u > profile.get().chatUntil)) profile.set({ chatUntil: u });
});

/** The window to announce (now or coming up), or null once it is over. Re-checks every minute. */
export function useTypingWindow() {
  const [, tick] = useState(0);
  useEffect(() => { const f = () => tick((n) => n + 1); subs.add(f); const t = setInterval(f, 60_000); return () => { subs.delete(f); clearInterval(t); }; }, []);
  return win && win.until > Date.now() ? win : null;
}

/** A time as the player's own clock shows it, with their zone's name, then the same moment in Eastern time ("Sun 7:00 PM AKST (11:00 PM EST)"); a player already on Eastern time sees it once. */
export const fmtWhen = (t: number) => {
  const d = new Date(t);
  const mine = d.toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  const est = d.toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  if (mine === est) return mine;
  const eastTime = d.toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  const eastDay = d.toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short' });
  const myDay = d.toLocaleString('en-US', { weekday: 'short' });
  return `${mine} (${eastDay === myDay ? '' : eastDay + ' '}${eastTime})`;
};
