// Kalshi REST client (signed when a key is configured). The read budget on the basic tier is 200 tokens/s with a
// 600-token burst and most reads cost 10; the same key also serves other apps, so this client stays at ~12 req/s.
import { kalshiPem, loadKalshiKey, signWith } from '../lib/sign.js';
import { Bucket, num, isoToS, sleep } from '../lib/util.js';

export const KALSHI_BASE = 'https://api.elections.kalshi.com';
const PREFIX = '/trade-api/v2';

export class Kalshi {
  constructor(env, { rate = 12, burst = 30 } = {}) {
    this.env = env; this.bucket = new Bucket(rate, burst); this.key = null; this.stats = { requests: 0, errors: 0, throttled: 0, lastError: null };
  }
  get signed() { return !!(this.env.KALSHI_API_KEY_ID && kalshiPem(this.env)); }
  async headers(path) {
    if (!this.signed) return {};
    if (!this.key) this.key = await loadKalshiKey(kalshiPem(this.env));
    const ts = String(Date.now());
    return { 'KALSHI-ACCESS-KEY': String(this.env.KALSHI_API_KEY_ID).trim(), 'KALSHI-ACCESS-TIMESTAMP': ts,
      'KALSHI-ACCESS-SIGNATURE': await signWith(this.key, ts + 'GET' + PREFIX + path.split('?')[0]) };
  }
  async get(path, params = {}, tries = 5) {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    const full = path + (q ? '?' + q : '');
    let delay = 500;
    for (let i = 0; i < tries; i++) {
      await this.bucket.take(1);
      this.stats.requests++;
      let r;
      try { r = await fetch(KALSHI_BASE + PREFIX + full, { headers: { accept: 'application/json', ...(await this.headers(full)) } }); }
      catch (e) { this.stats.errors++; this.stats.lastError = String(e.message || e); await sleep(delay); delay *= 2; continue; }
      if (r.status === 429 || r.status >= 500) { this.stats.throttled += r.status === 429; await r.body?.cancel(); await sleep(delay); delay *= 2; continue; }
      if (!r.ok) { this.stats.errors++; const t = await r.text(); this.stats.lastError = `HTTP ${r.status} ${full}: ${t.slice(0, 160)}`; throw new Error(this.stats.lastError); }
      return r.json();
    }
    this.stats.errors++; this.stats.lastError = `gave up ${full}`; throw new Error(this.stats.lastError);
  }
  async *pages(path, key, params = {}, maxPages = 400) {
    let cursor;
    for (let i = 0; i < maxPages; i++) {
      const d = await this.get(path, { limit: 1000, ...params, cursor });
      yield d[key] || [];
      cursor = d.cursor; if (!cursor) return;
    }
  }
}

// Compact market record kept in memory. Prices in dollars.
export function compactMarket(m) {
  return {
    t: m.ticker, e: m.event_ticker, s: m.event_ticker?.split('-')[0],
    title: m.title, sub: m.yes_sub_title, st: strikeType(m), fl: num(m.floor_strike), cap: num(m.cap_strike),
    yb: num(m.yes_bid_dollars), ya: num(m.yes_ask_dollars), ybs: num(m.yes_bid_size_fp), yas: num(m.yes_ask_size_fp),
    last: num(m.last_price_dollars), vol: num(m.volume_fp), v24: num(m.volume_24h_fp), oi: num(m.open_interest_fp),
    close: isoToS(m.close_time), exp: isoToS(m.expected_expiration_time), status: m.status, result: m.result || '',
    early: !!m.can_close_early, upd: Math.floor(Date.now() / 1000), u: underlying(m),
  };
}

// Kalshi labels "exactly N" markets as strike_type "less" with floor = cap = N (seen on KXSTARSHIPSPACE-26), so a
// market is a one-sided threshold only when the opposite bound is empty; equal bounds mean an exact-value bracket.
export function strikeType(m) {
  const st = m.strike_type || null, fl = num(m.floor_strike), cap = num(m.cap_strike);
  if (fl != null && cap != null && fl === cap) return 'exact';
  if ((st === 'less' || st === 'less_or_equal') && fl != null) return 'between';
  if ((st === 'greater' || st === 'greater_or_equal') && cap != null) return 'between';
  return st;
}

// What a strike is a strike *of*: markets in one event only form a ladder when they share it. Spread and player-prop
// events hold one ladder per team or player, identified by custom_strike (subject ids) and by the subtitle with its
// numbers removed ("Tommy DeVito: 20+" -> "tommy devito: +").
export function underlying(m) {
  const stem = String(m.ticker || '').split('-').pop().replace(/[\d.]+$/, '');
  const cs = m.custom_strike && typeof m.custom_strike === 'object' ? Object.keys(m.custom_strike).sort().map(k => k + '=' + m.custom_strike[k]).join(';') : '';
  // settlement time is part of the identity: "by 2025" and "by 2030" targets are not one ladder
  const sub = String(m.yes_sub_title || '').toLowerCase().replace(/[\d.,]+/g, '').replace(/\s+/g, ' ').trim();
  return `${stem}|${cs}|${sub}|${m.close_time || ''}`;
}

export const kalshiUrl = (ticker, series) => `https://kalshi.com/markets/${(series || ticker.split('-')[0]).toLowerCase()}`;
