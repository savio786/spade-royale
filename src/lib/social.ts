// Friends, as told by the game server: your friends, requests people sent you, and requests you sent.
// The server also says who is online right now, so names can light up.
import { useSyncExternalStore } from 'react';
import type { ClientMsg, SocialPerson } from '../../shared/protocol';
import { net } from './net';
import { profile } from './profile';
import { toast } from './toast';
import { sfx } from './sound';

export interface Social { loaded: boolean; friends: SocialPerson[]; incoming: SocialPerson[]; outgoing: SocialPerson[] }
const EMPTY: Social = { loaded: false, friends: [], incoming: [], outgoing: [] };
let state: Social = EMPTY;
const subs = new Set<() => void>();
const set = (s: Social) => { state = s; subs.forEach((f) => f()); };

// friends you have silenced: no "is online" pop-up for them (kept on this device)
const MUTE_KEY = 'sh.friendMute';
const readMuted = (): Set<string> => { try { return new Set(JSON.parse(localStorage.getItem(MUTE_KEY) || '[]')); } catch { return new Set(); } };
let muted = readMuted();
const lastPing = new Map<string, number>();   // a friend who keeps dropping and reconnecting only pings once every two minutes

net.on((m) => {
  if (m.t === 'social') {
    // tell the player when a friend has just come online (not for the first list after connecting)
    if (state.loaded) {
      const was = new Set(state.friends.filter((f) => f.online).map((f) => f.id));
      const now = Date.now();
      for (const f of m.friends) {
        if (!f.online || was.has(f.id) || muted.has(f.id) || now - (lastPing.get(f.id) ?? 0) < 120000) continue;
        lastPing.set(f.id, now);
        toast(`${f.name} is online`, 'info');
        sfx.friendOn();
      }
    }
    set({ loaded: true, friends: m.friends, incoming: m.incoming, outgoing: m.outgoing });
  } else if (m.t === 'friendMsg') {
    toast(m.message, m.ok ? 'info' : 'error');
    if (m.ok && /sent you a friend request|accepted/.test(m.message)) sfx.coins();
  }
});
// signing out or switching player: forget the previous player's friends
profile.onBeforeReset(() => set(EMPTY));

/** Friends need the live server; say so instead of silently queuing the tap. */
const live = (m: ClientMsg) => {
  if (net.status !== 'online') { toast('Friends need a connection to the game server — try again in a moment.', 'error'); return; }
  net.send(m);
};
export const social = {
  get: () => state,
  addByName: (name: string) => live({ t: 'friendRequest', name }),
  addById: (id: string) => live({ t: 'friendRequest', id }),
  accept: (id: string) => live({ t: 'friendRespond', id, accept: true }),
  reject: (id: string) => live({ t: 'friendRespond', id, accept: false }),
  remove: (id: string) => live({ t: 'friendRemove', id }),
  cancel: (id: string) => live({ t: 'friendCancel', id }),
  isMuted: (id: string) => muted.has(id),
  toggleMute: (id: string) => {
    muted = new Set(muted);
    if (!muted.delete(id)) muted.add(id);
    try { localStorage.setItem(MUTE_KEY, JSON.stringify([...muted])); } catch { /* private mode: fine, it just won't be remembered */ }
    set({ ...state });
  },
};

export function useSocial() {
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => state);
}

/** Friends that are online right now (for the lobby badge). */
export const onlineCount = (s: Social) => s.friends.filter((f) => f.online).length;
