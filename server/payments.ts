// Real payments on the website through PayPal Checkout or Stripe Checkout (no SDKs needed).
// PayPal: set PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET (and PAYPAL_ENV=sandbox while testing).
// Stripe: set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET. If both are set, PayPal is used.
// Without either, nothing can be bought
// (ALLOW_TEST_PURCHASES=1 lets a local test server accept free chat passes).
// Purchases are recorded here and handed to the player's device the next time it checks in.
import { createHmac, timingSafeEqual } from 'crypto';
import { loadJSON, saveJSON } from './storage';
import { productById, FOUNDER_CAP, FOUNDER_ENDS } from '../shared/products';

const KEY = (process.env.STRIPE_SECRET_KEY || '').trim();
const STRIPE_BASE = (process.env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/+$/, '');
const WH_SECRET = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
const stripeOn = () => /^(sk|rk)_(live|test)_/.test(KEY); // the webhook secret is optional: payments are confirmed when the player returns
const PP_ID = process.env.PAYPAL_CLIENT_ID || '';
const PP_SECRET = process.env.PAYPAL_CLIENT_SECRET || '';
const PP_BASE = (process.env.PAYPAL_API_BASE || (process.env.PAYPAL_ENV === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com')).replace(/\/+$/, '');
const paypalOn = () => !!PP_ID && !!PP_SECRET;
export const paymentProvider = (): 'paypal' | 'stripe' | null => (stripeOn() ? 'stripe' : paypalOn() ? 'paypal' : null);
export const paymentsEnabled = () => paymentProvider() !== null;

interface Grant { session: string; playerId: string; productId: string; at: number; claimed: boolean }
interface Store { grants: Grant[]; chatUntil: Record<string, number>; vipUntil: Record<string, number>; founders?: string[]; openFrom?: number; openUntil?: number } // ms epoch, -1 = lifetime

let store: Store = { grants: [], chatUntil: {}, vipUntil: {} };
export async function initPayments() { store = { ...store, ...(await loadJSON('purchases', store)) }; store.vipUntil ??= {}; store.founders ??= []; }
const save = () => saveJSON('purchases', () => store);

// ---- Founder Pass: lifetime VIP for the first FOUNDER_CAP buyers ----
const holds = new Map<string, number>();   // player id -> until: a spot is held for someone on the checkout page for 30 minutes
const HOLD_MS = 30 * 60_000;
export const isFounder = (playerId: string) => !!store.founders?.includes(playerId);
export const founderNumber = (playerId: string) => (store.founders?.indexOf(playerId) ?? -1) + 1;   // 1-based, 0 = not a founder
export function founderInfo() {
  const now = Date.now();
  for (const [k, u] of holds) if (u <= now) holds.delete(k);
  const taken = store.founders?.length ?? 0;
  const held = [...holds.keys()].filter((k) => !isFounder(k)).length;
  const left = Math.max(0, FOUNDER_CAP - taken - held);
  return { cap: FOUNDER_CAP, taken, left, endsAt: FOUNDER_ENDS, open: now < FOUNDER_ENDS && left > 0 };
}

/** Server-side truth for chat when real payments are on. */
const active = (u: number | undefined) => u === -1 || (typeof u === 'number' && u > Date.now());
export const isVip = (playerId: string) => active(store.vipUntil[playerId]);
/** A paid Chat Pass, or VIP membership (which includes chat). */
export function hasChatPass(playerId: string) {
  return active(store.chatUntil[playerId]) || isVip(playerId) || chatOpenUntil() > 0;
}
// ---- the monthly free-chat weekend: everyone can type from the first Saturday of each month, 12:00 am Eastern, to the end of that Sunday ----
const ET = 'America/New_York';
const etDay = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: ET, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);   // 2027-01-02
const etHour = (ms: number) => Number(new Intl.DateTimeFormat('en-US', { timeZone: ET, hour: '2-digit', hourCycle: 'h23' }).format(ms));
/** The instant that Eastern-time midnight starts on this calendar day (months/days may overflow, e.g. day 33). */
function etMidnight(y: number, m: number, d: number) {
  const day = new Date(Date.UTC(y, m - 1, d, 12));
  const want = day.toISOString().slice(0, 10);
  for (const off of [5, 4]) { const t = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), off); if (etDay(t) === want && etHour(t) === 0) return t; }
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 5);
}
/** This month's free weekend (first Saturday 00:00 ET to Monday 00:00 ET) while it is on right now, else null. Turn off with MONTHLY_FREE_CHAT=0. */
export function monthlyFreeWeekend(now = Date.now()): { from: number; until: number } | null {
  if (process.env.MONTHLY_FREE_CHAT === '0') return null;
  const [y, m] = etDay(now).split('-').map(Number);
  let sat = 1; while (new Date(Date.UTC(y, m - 1, sat, 12)).getUTCDay() !== 6) sat++;
  const from = etMidnight(y, m, sat), until = etMidnight(y, m, sat + 2);
  return now >= from && now < until ? { from, until } : null;
}
/** Free typing window for everyone: the owner's own window (from admin) or the monthly free weekend. Returns the end time while it is open right now, else 0. */
export function chatOpenUntil() { const u = store.openUntil ?? 0, f = store.openFrom ?? 0, n = Date.now(); return Math.max(u > n && f <= n ? u : 0, monthlyFreeWeekend(n)?.until ?? 0); }
/** The window as saved (it may start in the future): { from, until } or null. The monthly weekend is shown while it is on. */
export function chatOpenWindow() { const u = store.openUntil ?? 0; return u > Date.now() ? { from: store.openFrom ?? 0, until: u } : monthlyFreeWeekend(); }
export function setChatOpen(from: number, until: number) { store.openFrom = until > 0 ? from : 0; store.openUntil = until; save(); }

/** Everyone whose chat is on right now, for the owner's Admin page: from a Chat Pass (paid or free invite days), VIP, or both. until: ms epoch, -1 = lifetime. */
export function chatAccessList() {
  const ids = new Set([...Object.keys(store.chatUntil), ...Object.keys(store.vipUntil)]);
  const paid = new Set(store.grants.map((g) => g.playerId));
  return [...ids].flatMap((id) => {
    const pass = active(store.chatUntil[id]), vip = active(store.vipUntil[id]);
    if (!pass && !vip) return [];
    return [{ id, pass, passUntil: pass ? store.chatUntil[id] : 0, vip, vipUntil: vip ? store.vipUntil[id] : 0, paid: paid.has(id) }];
  });
}

/** Free Chat Pass days (invite rewards): adds to whatever the player already has. */
export function grantChatDays(playerId: string, days: number) {
  const cur = store.chatUntil[playerId] ?? 0;
  if (cur === -1) return;
  store.chatUntil[playerId] = Math.max(cur, Date.now()) + days * 864e5;
  save();
}

const backTo = (returnUrl: string, status: string) => `${returnUrl}${returnUrl.includes('?') ? '&' : '?'}purchase=${status}`;

export async function createCheckout(productId: string, playerId: string, returnUrl: string): Promise<string> {
  const p = productById(productId);
  if (!p) throw new Error('Unknown product');
  if (!/^https?:\/\/[^\s]+$/.test(returnUrl) || !playerId) throw new Error('Bad request');
  if (p.kind === 'founder') {
    if (isFounder(playerId)) throw new Error('You already have the Founder Pass. Thank you!');
    if (Date.now() >= FOUNDER_ENDS) throw new Error('The Founder Pass is no longer on sale.');
    const wasHeld = (holds.get(playerId) ?? 0) > Date.now();
    if (!wasHeld && founderInfo().left <= 0) throw new Error('All 50 Founder Passes have been taken.');
    holds.set(playerId, Date.now() + HOLD_MS);
  }
  if (paymentProvider() === 'paypal') return paypalCheckout(p.id, playerId, returnUrl);
  const form = new URLSearchParams({
    mode: 'payment',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(p.priceCents),
    'line_items[0][price_data][product_data][name]': `Spade Haven — ${p.name}`,
    client_reference_id: playerId,
    'metadata[playerId]': playerId,
    'metadata[productId]': p.id,
    success_url: backTo(returnUrl, 'success') + '&session_id={CHECKOUT_SESSION_ID}',
    cancel_url: backTo(returnUrl, 'cancel'),
  });
  const r = await fetch(`${STRIPE_BASE}/v1/checkout/sessions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  const j = (await r.json()) as { url?: string; error?: { message: string } };
  if (!r.ok || !j.url) throw new Error(j.error?.message || 'Stripe checkout failed');
  return j.url;
}

/** Verifies Stripe's signature, then records a paid checkout. Returns an HTTP status. */
export function handleWebhook(raw: string, sigHeader: string | undefined): number {
  if (!WH_SECRET) { console.warn('stripe webhook: STRIPE_WEBHOOK_SECRET is not set in the environment'); return 400; }
  if (!sigHeader) { console.warn('stripe webhook: request had no Stripe-Signature header'); return 400; }
  const items = sigHeader.split(',').map((kv) => { const i = kv.indexOf('='); return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()] as [string, string]; });
  const t = items.find(([k]) => k === 't')?.[1];
  const sigs = items.filter(([k]) => k === 'v1').map(([, v]) => v);   // Stripe may send several while a secret is being rotated
  if (!t || !sigs.length) { console.warn('stripe webhook: malformed signature header'); return 400; }
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) { console.warn('stripe webhook: timestamp too old or the server clock is off'); return 400; }
  const expected = createHmac('sha256', WH_SECRET).update(`${t}.${raw}`).digest('hex');
  const ok = sigs.some((v1) => v1.length === expected.length && timingSafeEqual(Buffer.from(expected), Buffer.from(v1)));
  if (!ok) { console.warn('stripe webhook: signature did not match. The signing secret in STRIPE_WEBHOOK_SECRET is probably not the one Stripe shows for this endpoint (secret starts with whsec_)'); return 400; }

  const event = JSON.parse(raw);
  if (event.type !== 'checkout.session.completed') return 200;
  const s = event.data.object;
  if (s.payment_status !== 'paid') return 200;
  const playerId = s.metadata?.playerId, productId = s.metadata?.productId;
  const p = productById(productId);
  if (!playerId || !p) return 200;
  record(s.id, playerId, p.id);
  return 200;
}

function record(session: string, playerId: string, productId: string) {
  const p = productById(productId);
  if (!p || store.grants.some((g) => g.session === session)) return;
  store.grants.push({ session, playerId, productId, at: Date.now(), claimed: false });
  if (p.kind === 'chat') {
    const cur = store.chatUntil[playerId] ?? 0;
    store.chatUntil[playerId] = p.chatDays === 0 || cur === -1 ? -1 : Math.max(cur, Date.now()) + p.chatDays! * 864e5;
  }
  if (p.kind === 'founder') {
    // paid for: always delivered, even if the 50 spots filled while they were paying (the spot was held for them)
    store.founders ??= [];
    if (!store.founders.includes(playerId)) { store.founders.push(playerId); if (store.founders.length > FOUNDER_CAP) console.warn(`founder pass: ${store.founders.length} sold, more than the cap of ${FOUNDER_CAP}`); }
    holds.delete(playerId);
    store.vipUntil[playerId] = -1;   // VIP for life (it includes chat)
  }
  if (p.kind === 'vip') {
    const cur = store.vipUntil[playerId] ?? 0;
    store.vipUntil[playerId] = cur === -1 ? -1 : Math.max(cur, Date.now()) + p.vipDays! * 864e5;
  }
  save();
}

/** After the player returns from Stripe Checkout: ask Stripe whether that session was paid, and record it once. */
export async function stripeConfirm(sessionId: string): Promise<{ ok: boolean; pending?: boolean; error?: string }> {
  if (!stripeOn() || !/^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(sessionId)) return { ok: false, error: 'Bad request' };
  if (store.grants.some((g) => g.session === sessionId)) return { ok: true };
  const r = await fetch(`${STRIPE_BASE}/v1/checkout/sessions/${sessionId}`, { headers: { authorization: `Bearer ${KEY}` } });
  const s = (await r.json().catch(() => ({}))) as any;
  if (!r.ok) { console.warn('stripe confirm', r.status, s.error?.message); return { ok: false, error: 'Could not check the payment with Stripe' }; }
  if (s.payment_status !== 'paid') return { ok: false, pending: s.status === 'complete', error: 'The payment has not completed' };
  const p = productById(s.metadata?.productId);
  const playerId = s.metadata?.playerId;
  if (!p || !playerId || s.currency !== 'usd' || s.amount_total !== p.priceCents) { console.warn('stripe: session did not match a product', sessionId); return { ok: false, error: 'The payment could not be matched to an item' }; }
  record(s.id, playerId, p.id);
  return { ok: true };
}

// ---------- PayPal ----------
let ppToken = { value: '', until: 0 };
async function paypalToken() {
  if (ppToken.value && ppToken.until > Date.now() + 60_000) return ppToken.value;
  const r = await fetch(`${PP_BASE}/v1/oauth2/token`, {
    method: 'POST',
    headers: { authorization: 'Basic ' + Buffer.from(`${PP_ID}:${PP_SECRET}`).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  const j = (await r.json()) as { access_token?: string; expires_in?: number };
  if (!r.ok || !j.access_token) throw new Error('PayPal is unavailable right now');
  ppToken = { value: j.access_token, until: Date.now() + (j.expires_in ?? 300) * 1000 };
  return ppToken.value;
}
async function pp(path: string, init: { method: string; body?: unknown; requestId?: string }) {
  const headers: Record<string, string> = { authorization: `Bearer ${await paypalToken()}`, 'content-type': 'application/json' };
  if (init.requestId) headers['PayPal-Request-Id'] = init.requestId;
  const r = await fetch(`${PP_BASE}${path}`, { method: init.method, headers, body: init.body ? JSON.stringify(init.body) : undefined });
  return { ok: r.ok, status: r.status, j: (await r.json().catch(() => ({}))) as any };
}
const usd = (cents: number) => (cents / 100).toFixed(2);

async function paypalCheckout(productId: string, playerId: string, returnUrl: string) {
  const p = productById(productId)!;
  const { ok, j } = await pp('/v2/checkout/orders', {
    method: 'POST',
    body: {
      intent: 'CAPTURE',
      purchase_units: [{ reference_id: p.id, custom_id: `${playerId}|${p.id}`, description: `Spade Haven — ${p.name}`, amount: { currency_code: 'USD', value: usd(p.priceCents) } }],
      payment_source: { paypal: { experience_context: { brand_name: 'Spade Haven', shipping_preference: 'NO_SHIPPING', user_action: 'PAY_NOW', return_url: backTo(returnUrl, 'paypal'), cancel_url: backTo(returnUrl, 'cancel') } } },
    },
  });
  const link = (j.links as { rel: string; href: string }[] | undefined)?.find((l) => l.rel === 'payer-action' || l.rel === 'approve');
  if (!ok || !link) throw new Error(j.message || 'PayPal checkout failed');
  return link.href;
}

/** After the player approves on PayPal: take the money (server side), check it, and record the purchase once. */
export async function paypalCapture(orderId: string): Promise<{ ok: boolean; error?: string }> {
  if (!paypalOn() || !/^[A-Z0-9-]{5,40}$/i.test(orderId)) return { ok: false, error: 'Bad request' };
  if (store.grants.some((g) => g.session === `pp:${orderId}`)) return { ok: true }; // already delivered
  let { ok, status, j } = await pp(`/v2/checkout/orders/${orderId}/capture`, { method: 'POST', requestId: `cap-${orderId}` });
  if (!ok && status === 422) ({ ok, j } = await pp(`/v2/checkout/orders/${orderId}`, { method: 'GET' })); // e.g. captured on an earlier try
  if (!ok || j.status !== 'COMPLETED') return { ok: false, error: 'The payment was not completed' };
  const unit = j.purchase_units?.[0];
  const cap = unit?.payments?.captures?.[0];
  const [playerId, productId] = String(cap?.custom_id || unit?.custom_id || '').split('|');
  const p = productById(productId);
  if (!p || !playerId || cap?.status !== 'COMPLETED' || cap.amount?.currency_code !== 'USD' || cap.amount?.value !== usd(p.priceCents)) {
    console.warn('paypal: capture did not match a product', orderId);
    return { ok: false, error: 'The payment could not be matched to an item' };
  }
  record(`pp:${orderId}`, playerId, p.id);
  return { ok: true };
}

/** When this player's typing chat runs until, counting a Chat Pass, VIP and the owner's open weekend (ms epoch, -1 = lifetime, 0 = none). */
export function chatAccessUntil(playerId: string) {
  const vals = [store.chatUntil[playerId] ?? 0, store.vipUntil[playerId] ?? 0, chatOpenUntil()];
  if (vals.includes(-1)) return -1;
  const m = Math.max(...vals);
  return m > Date.now() ? m : 0;
}

/** Hands over purchases the device hasn't received yet (each only once). */
export function claim(playerId: string) {
  const out = store.grants.filter((g) => g.playerId === playerId && !g.claimed);
  const own = store.chatUntil[playerId] ?? 0, open = chatOpenUntil();
  const paid = { chatUntil: own === -1 ? -1 : Math.max(own, open), vipUntil: store.vipUntil[playerId] ?? 0, founder: founderNumber(playerId) };
  if (!out.length) return { grants: [], ...paid };
  out.forEach((g) => (g.claimed = true));
  save();
  return { grants: out.map((g) => ({ productId: g.productId, session: g.session })), ...paid };
}
