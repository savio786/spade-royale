// One question for the players ("What should we build next?"). Everyone with an account gets one vote;
// results appear after you vote (or when the poll closes). To run a new poll, change POLL below (new id!) and push.
import { loadJSON, saveJSON } from './storage';

export interface PollOption { id: string; label: string }
export interface PollDef { id: string; question: string; options: PollOption[]; endsAt: number }

export const POLL: PollDef = {
  id: 'next-2026-12',
  question: 'What should we build next?',
  endsAt: Date.parse('2026-12-27T18:00:00Z'),   // Sunday 9:00 am Alaska
  options: [
    { id: 'tournaments', label: 'Weekly tournaments with prizes' },
    { id: 'avatars', label: 'More avatars and table looks' },
    { id: 'challenges', label: 'Daily challenges with bigger rewards' },
    { id: 'bots', label: 'A difficulty setting for the bots' },
    { id: 'friends', label: 'Easier ways to play with friends' },
  ],
};

interface Store { votes: Record<string, Record<string, string>>; ips: Record<string, Record<string, number>> }
let store: Store = { votes: {}, ips: {} };
export async function initPoll() { store = { ...store, ...(await loadJSON('poll', store)) }; }
const save = () => saveJSON('poll', () => store);
const IP_MAX = 3;   // votes from one network, so a person can't stuff the box with new accounts

export interface PollView { poll: PollDef | null; closed: boolean; mine?: string; counts?: Record<string, number>; total?: number; message?: string }

export function pollView(pid: string | undefined, message?: string): PollView {
  const closed = Date.now() >= POLL.endsAt;
  const mine = pid ? store.votes[POLL.id]?.[pid] : undefined;
  const v: PollView = { poll: POLL, closed, ...(mine ? { mine } : {}), ...(message ? { message } : {}) };
  if (mine || closed) {
    const counts: Record<string, number> = Object.fromEntries(POLL.options.map((o) => [o.id, 0]));
    for (const o of Object.values(store.votes[POLL.id] ?? {})) if (o in counts) counts[o]++;
    v.counts = counts; v.total = Object.values(counts).reduce((a, b) => a + b, 0);
  }
  return v;
}

export function pollVote(pid: string, ip: string, option: string): PollView {
  if (Date.now() >= POLL.endsAt) return pollView(pid, 'This poll has closed.');
  if (!POLL.options.some((o) => o.id === option)) return pollView(pid, 'Pick one of the choices.');
  const votes = (store.votes[POLL.id] ??= {});
  if (votes[pid]) return pollView(pid, 'You already voted. Thank you!');
  const ips = (store.ips[POLL.id] ??= {});
  if ((ips[ip] ?? 0) >= IP_MAX) return pollView(pid, 'Several votes have already come from this network.');
  votes[pid] = option; ips[ip] = (ips[ip] ?? 0) + 1;
  save();
  return pollView(pid, 'Thanks! Your vote is in.');
}
