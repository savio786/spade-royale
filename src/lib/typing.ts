// The owner's free typing-chat weekend: the server tells every device about it in `welcome` (from/until, ms epoch).
import { useEffect, useState } from 'react';
import { net } from './net';

let win: { from: number; until: number } | null = null;
const subs = new Set<() => void>();
net.on((m) => { if (m.t === 'welcome') { win = m.typing ?? null; subs.forEach((f) => f()); } });

/** The window to announce (now or coming up), or null once it is over. Re-checks every minute. */
export function useTypingWindow() {
  const [, tick] = useState(0);
  useEffect(() => { const f = () => tick((n) => n + 1); subs.add(f); const t = setInterval(f, 60_000); return () => { subs.delete(f); clearInterval(t); }; }, []);
  return win && win.until > Date.now() ? win : null;
}
