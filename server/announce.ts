// Owner announcements by email: one separate email per player (nobody sees anyone else's address), signed "Spade Haven Team",
// each with a one-tap unsubscribe link. Players who unsubscribed are skipped. Addresses are never written to the server log.
import { createHmac, timingSafeEqual } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import { loadJSON, saveJSON } from './storage';
import { sendMail, mailConfigured } from './mail';
import type { Account } from './accounts';
import { isBanned } from './moderation';

const SITE = (process.env.PUBLIC_URL || 'https://play.sedigitaltransformation.com').replace(/\/+$/, '');
const SECRET = () => (process.env.ADMIN_KEY || '').trim();
const token = (id: string) => createHmac('sha256', SECRET()).update(`unsub:${id}`).digest('hex').slice(0, 32);

let out: { ids: string[] } | null = null;
const optouts = async () => (out ??= await loadJSON('mailoptout', { ids: [] as string[] }));

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Players who can be emailed an announcement: an email on file, not suspended, not unsubscribed. */
export async function recipients(accounts: Account[]) {
  const o = new Set((await optouts()).ids);
  const seen = new Set<string>();
  return accounts.filter((a) => {
    const e = (a.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || seen.has(e) || o.has(a.id) || isBanned(a.id)) return false;
    seen.add(e); return true;
  });
}

export const status = { running: false, total: 0, sent: 0, failed: 0, at: 0, subject: '' };

const build = (a: { id: string }, subject: string, body: string) => {
  const link = `${SITE}/api/unsub?id=${encodeURIComponent(a.id)}&t=${token(a.id)}`;
  const foot = `You are getting this because you have a Spade Haven account. To stop announcements like this one, open: ${link}`;
  const text = `${body}\n\nSpade Haven Team\n${SITE}\n\n${foot}`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#222">${body.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('')}<p>Spade Haven Team<br><a href="${SITE}">${SITE.replace(/^https?:\/\//, '')}</a></p><p style="font-size:12px;color:#777">You are getting this because you have a Spade Haven account. <a href="${link}">Stop announcements like this one</a>.</p></div>`;
  return { subject, text, html };
};

export async function sendTest(to: string, subject: string, body: string) {
  const m = build({ id: 'test' }, `[TEST] ${subject}`, body);
  return sendMail(to, m.subject, m.text, m.html);
}

/** Sends one email at a time (a gentle pace for the mail service) in the background; progress is in `status`. */
export async function sendAll(list: Account[], subject: string, body: string) {
  if (status.running) return false;
  Object.assign(status, { running: true, total: list.length, sent: 0, failed: 0, at: Date.now(), subject });
  void (async () => {
    for (const a of list) {
      const m = build(a, subject, body);
      (await sendMail(a.email!.trim(), m.subject, m.text, m.html)) ? status.sent++ : status.failed++;
      await new Promise((r) => setTimeout(r, 700));
    }
    status.running = false;
    console.log(`[admin] announcement "${subject}" finished: ${status.sent} sent, ${status.failed} failed of ${status.total}`);
  })();
  return true;
}

export { mailConfigured };

/** GET /api/unsub?id=…&t=… from the link in each email. */
export async function unsubApi(res: ServerResponse, url: URL) {
  const id = String(url.searchParams.get('id') || '').slice(0, 64), t = String(url.searchParams.get('t') || '');
  const want = SECRET() ? token(id) : '';
  const ok = !!want && t.length === want.length && timingSafeEqual(Buffer.from(t), Buffer.from(want));
  if (ok) { const o = await optouts(); if (!o.ids.includes(id)) { o.ids.push(id); saveJSON('mailoptout', () => out); } }
  res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
  res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:Arial,sans-serif;max-width:480px;margin:60px auto;padding:0 16px"><h2>${ok ? 'You are unsubscribed' : 'This link is not valid'}</h2><p>${ok ? 'You will not get announcements from Spade Haven any more. Emails about your account, like a password reset, still work.' : 'Open the link from the email again, or reply to the email and we will help.'}</p></body>`);
}
