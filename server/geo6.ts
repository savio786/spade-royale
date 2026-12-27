// Place lookup for the newer style of internet address (IPv6), done on this server from a bundled, sorted table (nothing is sent anywhere).
// The table is read as a stream and never kept in memory, so it is safe on a small server; answers are remembered.
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rename, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import { createGunzip } from 'node:zlib';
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
let gz = '';
function gzFile(): string {
  if (gz) return gz;
  const req = createRequire(import.meta.url);
  gz = path.join(path.dirname(req.resolve('@ip-location-db/geolite2-city/package.json')), 'geolite2-city-ipv6.csv.gz');
  return gz;
}

// The table is unpacked once into a temporary file (a background stream, so the game is never held up) and then searched by byte position:
// each lookup reads a few small pieces of the file and keeps nothing in memory.
const flat = path.join(os.tmpdir(), 'spade-geo6.csv');
let building: Promise<boolean> | null = null;
let ready = false;
async function ensureTable(): Promise<boolean> {
  if (ready) return true;
  building ??= (async () => {
    try { if ((await stat(flat)).size > 50_000_000) return (ready = true); } catch { /* not unpacked yet */ }
    try {
      console.log('geo6: unpacking the address table');
      const tmp = `${flat}.${process.pid}.tmp`;
      await new Promise<void>((res, rej) => { const w = createWriteStream(tmp); createReadStream(gzFile()).pipe(createGunzip()).pipe(w); w.on('finish', () => res()); w.on('error', rej); });
      await rename(tmp, flat);
      console.log('geo6: address table ready');
      return (ready = true);
    } catch (e) { console.log('geo6: unpack failed:', (e as Error).message); building = null; return false; }
  })();
  return building;
}

async function findInFile(n: bigint): Promise<string> {
  const fh = await open(flat, 'r');
  try {
    const size = (await fh.stat()).size, buf = Buffer.alloc(2048);
    const lineAt = async (pos: number): Promise<{ start: number; line: string; next: number } | null> => {
      // the first whole line that begins at or after pos
      let p = pos;
      if (p > 0) { const r = await fh.read(buf, 0, 2048, Math.max(0, p - 1)); const t = buf.toString('latin1', 0, r.bytesRead); const nl = t.indexOf('\n'); if (nl < 0) return null; p = Math.max(0, p - 1) + nl + 1; }
      if (p >= size) return null;
      const r = await fh.read(buf, 0, 2048, p); const t = buf.toString('latin1', 0, r.bytesRead); const nl = t.indexOf('\n');
      return { start: p, line: nl < 0 ? t : t.slice(0, nl), next: p + (nl < 0 ? t.length : nl + 1) };
    };
    let lo = 0, hi = size, best: string | null = null;
    for (let i = 0; i < 40 && lo < hi; i++) {
      const mid = Math.floor((lo + hi) / 2);
      const l = await lineAt(mid);
      if (!l || l.start >= hi) { hi = mid; continue; }
      const cols = l.line.split(',');
      const s = v6ToBig(cols[0]);
      if (s === null) { lo = l.next; continue; }
      if (s <= n) { best = l.line; lo = l.next; } else hi = mid;
    }
    if (!best) return '';
    const c = best.split(','); const e = v6ToBig(c[1]);
    return e !== null && n <= e ? [c[5], c[3]].filter(Boolean).join(', ') : '';
  } finally { await fh.close(); }
}

/** City and state for IPv6 addresses ("" when unknown or while the table is still being unpacked after a restart). */
export async function lookupV6(ips: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ok = ready || (await Promise.race([ensureTable(), new Promise<boolean>((r) => setTimeout(() => r(false), 30000))]));
  for (const ip of new Set(ips)) {
    const c = cache.get(ip); if (c !== undefined) { out.set(ip, c); continue; }
    const n = v6ToBig(ip); if (n === null) { out.set(ip, ''); continue; }
    if (!ok) { out.set(ip, ''); continue; }
    let v = ''; try { v = await findInFile(n); } catch { /* unknown */ }
    if (cache.size > 5000) cache.clear();
    cache.set(ip, v); out.set(ip, v);
  }
  return out;
}

/** Unpack the address table in the background right after a start, so the first admin visit already has places. */
export function warmV6(): void { void ensureTable(); }

export function cachedV6(ip: string): string { return cache.get(ip) ?? ''; }
