// Extra protection for typed chat (quick phrases and emoji are exempt): a short warm-up after connecting, no links,
// no long runs of one character, and no repeating the same message. Repeating it a third time counts as a strike.
export interface GuardState { since: number; seen?: { t: number; k: string }[] }
export const WARM_UP_MS = 45_000;
const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]{2,}\.(com|net|org|io|gg|me|co|xyz|ly|app|info|se|ru|tk|ml|ga|cf|gq|link|click|top|site|online|shop|bet|vip)\b)/i;

export type Guard = { ok: true; text: string } | { ok: false; error: string; spam?: boolean };

export function guardTyped(c: GuardState, text: string, now: number): Guard {
  const wait = Math.ceil((WARM_UP_MS - (now - c.since)) / 1000);
  if (wait > 0) return { ok: false, error: `Welcome! Typing opens in ${wait} seconds. Quick phrases and emoji work right away.` };
  if (LINK.test(text) || LINK.test(text.replace(/\s*(\.|dot|\(dot\))\s*/gi, '.'))) return { ok: false, error: 'Links are not allowed in chat.' };
  const clean = text.replace(/(.)\1{4,}/gu, '$1$1$1').trim();
  const k = clean.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  if (!k) return { ok: false, error: 'Write a real message, please.' };
  const seen = (c.seen = (c.seen ?? []).filter((x) => now - x.t < 60_000));
  const same = seen.filter((x) => x.k === k).length;
  seen.push({ t: now, k });
  if (same >= 1) return { ok: false, error: 'Please do not repeat the same message.', spam: same >= 2 };
  return { ok: true, text: clean };
}
