// Kalshi REST client (signed when a key is configured). The account's read budget is 300 tokens/s with a 900-token burst
// (GET /account/limits) and most reads cost 10; the same key also serves other apps, so this client stays at 14 req/s.
import { kalshiPem, loadKalshiKey, signWith } from '../lib/sign.js';
import { Bucket, sleep } from '../lib/util.js';

export const KALSHI_BASE = 'https://api.elections.kalshi.com';
const PREFIX = '/trade-api/v2';

export class Kalshi {
  constructor(env, { rate = 12, burst = 30 } = {}) {
    this.env = env; this.base = env.KALSHI_BASE || KALSHI_BASE; this.bucket = new Bucket(rate, burst); this.key = null; this.stats = { requests: 0, errors: 0, throttled: 0, lastError: null };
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
    const full = path + (q ? (path.includes('?') ? '&' : '?') + q : '');
    let delay = 500;
    for (let i = 0; i < tries; i++) {
      await this.bucket.take(1);
      this.stats.requests++;
      let r;
      try { r = await fetch(this.base + PREFIX + full, { headers: { accept: 'application/json', ...(await this.headers(full)) } }); }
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
