// Moderation log of typed chat (quick phrases and emoji are not kept): who said what, when and where, for 14 days.
// Held at most CAP lines so the saved file stays small; busy days push the oldest lines out first.
import { loadJSON, saveJSON } from './storage';

export interface ChatLogLine { at: number; id: string; name: string; where: string; text: string; hid?: boolean }
const KEEP_MS = 14 * 864e5, CAP = 4000;
let store: { lines: ChatLogLine[] } = { lines: [] };
const save = () => saveJSON('chatlog', () => store);

const prune = () => {
  const cutoff = Date.now() - KEEP_MS;
  let i = 0; while (i < store.lines.length && store.lines[i].at < cutoff) i++;
  if (i) store.lines.splice(0, i);
  if (store.lines.length > CAP) store.lines.splice(0, store.lines.length - CAP);
};

export async function initChatLog() {
  const s = await loadJSON<{ lines: ChatLogLine[] }>('chatlog', store);
  store = { lines: Array.isArray(s.lines) ? s.lines : [] };
  prune();
}

export function logChat(l: Omit<ChatLogLine, 'at'>) {
  store.lines.push({ at: Date.now(), ...l, text: l.text.slice(0, 200) });
  prune(); save();
}

/** Newest first. player: part of a name or the exact id. word: part of the text. where: 'lobby' or part of a table name. */
export function searchChatLog(q: { player?: string; word?: string; where?: string; limit?: number }) {
  const p = (q.player ?? '').trim().toLowerCase(), w = (q.word ?? '').trim().toLowerCase(), wh = (q.where ?? '').trim().toLowerCase();
  const out: ChatLogLine[] = [];
  for (let i = store.lines.length - 1; i >= 0 && out.length < Math.min(q.limit ?? 200, 300); i--) {
    const l = store.lines[i];
    if (p && !(l.name.toLowerCase().includes(p) || l.id === q.player!.trim())) continue;
    if (w && !l.text.toLowerCase().includes(w)) continue;
    if (wh && !l.where.toLowerCase().includes(wh)) continue;
    out.push(l);
  }
  return { rows: out, kept: store.lines.length, since: store.lines[0]?.at ?? 0 };
}
