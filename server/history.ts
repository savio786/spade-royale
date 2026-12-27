// Every finished online game, kept for each player on the server (not just on their phone), so their record is complete
// and can never be shortened by an old copy of their profile. The totals also lift the games/wins shown on the profile card.
import { getRecord, putRecord } from './storage';

export interface GameRec { t: number; m: string; b: number; c: string; ch: 0 | 1; r: 'W' | 'L' | '2' }
export interface Tally { played: number; won: number; challengePlayed: number; challengeWon: number; since: number; games: GameRec[] }

const KEEP = 400;   // the most recent games kept in detail; the totals count all of them
const key = (id: string) => `ghist-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
const chain = new Map<string, Promise<unknown>>();   // one save at a time per player, so two games ending together never lose a line

export const readTally = (id: string) => getRecord<Tally>(key(id)).catch(() => null);

export function noteGame(id: string, g: GameRec) {
  const prev = chain.get(id) ?? Promise.resolve();
  const next = prev.then(async () => {
    const t: Tally = (await readTally(id)) ?? { played: 0, won: 0, challengePlayed: 0, challengeWon: 0, since: Date.now(), games: [] };
    t.played++; if (g.r !== 'L') t.won++;
    if (g.ch) { t.challengePlayed++; if (g.r === 'W') t.challengeWon++; }
    t.games.push(g); if (t.games.length > KEEP) t.games.splice(0, t.games.length - KEEP);
    await putRecord(key(id), t);
  }).catch((e) => console.error('history', e)).finally(() => { if (chain.get(id) === next) chain.delete(id); });
  chain.set(id, next);
}

/** A saved profile with its games/wins raised to what the server has counted (never lowered). */
export async function raiseStats<P extends Record<string, unknown> | null>(profile: P, id: string, adjust?: { played?: number; won?: number }): Promise<P> {
  if (!profile) return profile;
  const t = await readTally(id);
  const st = { ...((profile.stats ?? {}) as Record<string, number>) };
  const add = adjust ?? {};
  const played = Math.max(Number(st.played) || 0, (t?.played ?? 0) + (add.played ?? 0));
  const won = Math.max(Number(st.won) || 0, (t?.won ?? 0) + (add.won ?? 0));
  if (played === st.played && won === st.won) return profile;
  return { ...profile, stats: { ...st, played, won } };
}
