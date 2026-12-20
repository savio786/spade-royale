// The lobby poll, as told by the game server. One vote per player; the results show once you have voted.
import { useSyncExternalStore } from 'react';
import type { ServerMsg } from '../../shared/protocol';
import { net } from './net';
import { profile } from './profile';
import { toast } from './toast';
import { sfx } from './sound';

export type PollState = Extract<ServerMsg, { t: 'poll' }>;
let state: PollState | null = null;
const subs = new Set<() => void>();
const set = (s: PollState | null) => { state = s; subs.forEach((f) => f()); };

net.on((m) => {
  if (m.t !== 'poll') return;
  if (m.message) toast(m.message, /thank/i.test(m.message) ? 'info' : 'error');
  if (m.message && /vote is in/i.test(m.message)) sfx.coins();
  set(m);
});
profile.onBeforeReset(() => set(null));   // a different player: their vote, not the last one's

export const poll = {
  get: () => state,
  load: () => { if (net.status === 'online') net.send({ t: 'pollGet' }); },
  vote: (option: string) => { if (net.status !== 'online') { toast('Voting needs a connection to the game server.', 'error'); return; } net.send({ t: 'pollVote', option }); },
};
export const usePoll = () => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => state);
/** True when there is an open poll this player has not voted in yet (for the little dot on the button). */
export const needsVote = (s: PollState | null) => !!s && !!s.poll && !s.closed && !s.mine;
