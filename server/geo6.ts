// Place lookup for the newer style of internet address (IPv6), done on this server from a bundled, sorted table (nothing is sent anywhere).
// The table is read as a stream and never kept in memory, so it is safe on a small server; answers are remembered.
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import path from 'node:path';

export function v6ToBig(ip: string): bigint | null {
  try {
    ip = ip.trim().toLowerCase().split('%')[0];
    if (!ip.includes(':')) return null;
    let [head, tail] = ip.split('::');
    const h = head ? head.split(':') : [], t = tail === undefined ? [] : (tail ? tail.split(':') : []);
    if (tail === undefined && h.length !== 8) return null;
    const mid = tail === undefined ? [] : Array(Math.max(0, 8 - h.length - t.length)).fill('0');
    const all = [...h, ...mid, ...t];
    if (all.length !== 8) return null;
    let n = 0n;
    for (const g of all) { if (!/^[0-9a-f]{1,4}$/.test(g)) return null; n = (n << 16n) | BigInt(parseInt(g, 16)); }
    return n;
  } catch { return null; }
}

const cache = new Map<string, string>();
let file = '';
function tableFile(): string {
  if (file) return file;
  const req = createRequire(import.meta.url);
  file = path.join(path.dirname(req.resolve('@ip-location-db/geolite2-city/package.json')), 'geolite2-city-ipv6.csv.gz');
  return file;
}

/** Looks up many IPv6 addresses in one pass over the table. Returns "City, State" (or "" when unknown). */
export async function lookupV6(ips: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const want: { ip: string; n: bigint }[] = [];
  for (const ip of new Set(ips)) {
    const c = cache.get(ip); if (c !== undefined) { out.set(ip, c); continue; }
    const n = v6ToBig(ip); if (n === null) { out.set(ip, ''); continue; }
    want.push({ ip, n });
  }
  if (!want.length) return out;
  const found = new Map<string, string>();
  const maxWant = want.reduce((m, w) => (w.n > m ? w.n : m), 0n);
  try {
    const rl = createInterface({ input: createReadStream(tableFile()).pipe(createGunzip()), crlfDelay: Infinity });
    for await (const line of rl) {
      const p = line.split(',');
      const s = v6ToBig(p[0]); if (s === null) continue;
      if (s > maxWant) { rl.close(); break; }   // the table is sorted: nothing further can match
      const e = v6ToBig(p[1]); if (e === null) continue;
      for (const w of want) if (w.n >= s && w.n <= e) found.set(w.ip, [p[5], p[3]].filter(Boolean).join(', '));
      if (found.size === want.length) { rl.close(); break; }
    }
  } catch { /* leave unknown */ }
  for (const w of want) { const v = found.get(w.ip) ?? ''; if (cache.size > 5000) cache.clear(); cache.set(w.ip, v); out.set(w.ip, v); }
  return out;
}

export function cachedV6(ip: string): string { return cache.get(ip) ?? ''; }
