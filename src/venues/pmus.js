// Polymarket US. Reads go to the public gateway (edge-cached for 30 s, so a unique `_` parameter forces a fresh
// read, as found in btc-window); the signed API at api.polymarket.us is the fallback when the gateway fails.
import { loadPmKey } from '../lib/sign.js';
import { Bucket, bytesToB64, num, isoToS, sleep } from '../lib/util.js';

export const PM_GATEWAY = 'https://gateway.polymarket.us';
export const PM_API = 'https://api.polymarket.us';

export class Poly {
  constructor(env, { rate = 12, burst = 20 } = {}) {
    this.env = env; this.bucket = new Bucket(rate, burst); this.key = null; this.stats = { requests: 0, errors: 0, throttled: 0, lastError: null };
  }
  get signed() { return !!(this.env.POLYMARKET_US_KEY_ID && this.env.POLYMARKET_US_SECRET_KEY); }
  async authHeaders(path) {
    if (!this.key) this.key = await loadPmKey(this.env.POLYMARKET_US_SECRET_KEY);
    const ts = String(Date.now());
    const sig = await crypto.subtle.sign({ name: 'Ed25519' }, this.key.key, new TextEncoder().encode(ts + 'GET' + path.split('?')[0]));
    return { 'X-PM-Access-Key': String(this.env.POLYMARKET_US_KEY_ID).trim(), 'X-PM-Timestamp': ts, 'X-PM-Signature': bytesToB64(sig) };
  }
  async get(path, params = {}, { fresh = false, tries = 4 } = {}) {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    if (fresh) q.set('_', String(Date.now()));
    const full = path + (q.toString() ? '?' + q : '');
    let delay = 500;
    for (let i = 0; i < tries; i++) {
      await this.bucket.take(1); this.stats.requests++;
      let r;
      try { r = await fetch(PM_GATEWAY + full, { headers: { accept: 'application/json', 'user-agent': 'game-pal/1.0' } }); }
      catch (e) { r = null; this.stats.lastError = String(e.message || e); }
      if ((!r || r.status >= 500) && this.signed) {
        try { r = await fetch(PM_API + full, { headers: { accept: 'application/json', ...(await this.authHeaders(full)) } }); } catch (e) { r = null; }
      }
      if (!r || r.status === 429 || r.status >= 500) { this.stats.throttled += r?.status === 429; await r?.body?.cancel(); await sleep(delay); delay *= 2; continue; }
      if (r.status === 404) { await r.body?.cancel(); return null; }
      if (!r.ok) { this.stats.errors++; const t = await r.text(); this.stats.lastError = `HTTP ${r.status} ${path}: ${t.slice(0, 160)}`; throw new Error(this.stats.lastError); }
      return r.json();
    }
    this.stats.errors++; this.stats.lastError = `gave up ${path}`; throw new Error(this.stats.lastError);
  }
  async *pages(path, key, params = {}, maxPages = 800) {
    for (let off = 0, i = 0; i < maxPages; i++, off += 100) {
      const d = await this.get(path, { limit: 100, offset: off, ...params });
      const xs = (d && d[key]) || []; yield xs;
      if (xs.length < 100) return;
    }
  }
}

const amt = x => (x == null ? null : typeof x === 'object' ? num(x.value) : num(x));

// Compact catalog record. For two-sided markets "YES" is the side with long=true.
export function compactPmMarket(m) {
  const sides = (m.marketSides || []).map(s => ({ long: !!s.long, label: s.description, team: s.team ? { name: s.team.name, abbr: s.team.abbreviation, alias: s.team.alias, safe: s.team.safeName, league: s.team.league } : null }));
  const apt = m.assetPriceTerms || null;
  return {
    slug: m.slug, q: m.question, cat: m.category, type: m.sportsMarketTypeV2 || m.marketType || (apt && apt.marketType) || '',
    game: m.gameId || null, start: isoToS(m.gameStartTime || m.startDate), end: isoToS(m.endDate), line: num(m.line),
    tick: num(m.orderPriceMinTickSize), fee: num(m.feeCoefficient), sides, closed: !!m.closed, active: !!m.active,
    asset: apt ? { cls: apt.asset?.assetClass, sym: apt.asset?.symbol, mtype: apt.marketType, index: apt.indexSymbol, ptb: amt(apt.priceToBeat), settle: amt(apt.settlementPrice) } : null,
    upd: Math.floor(Date.now() / 1000),
  };
}

export function parseBbo(b) {
  const md = (b && b.marketData) || null; if (!md) return null;
  return { bid: amt(md.bestBid), ask: amt(md.bestAsk), last: amt(md.lastTradePx), bs: null, as: null, state: md.state || null, t: Math.floor(Date.now() / 1000) };
}

// Full book -> levels (bids high to low, asks low to high) and a top-of-book quote with sizes.
export function parseBook(b) {
  const md = (b && b.marketData) || null; if (!md) return null;
  const lv = xs => (xs || []).map(x => [amt(x.px), num(x.qty)]).filter(x => x[0] != null && x[1] > 0);
  const bids = lv(md.bids).sort((a, c) => c[0] - a[0]), asks = lv(md.offers).sort((a, c) => a[0] - c[0]);
  return { bids, asks, bid: bids[0]?.[0] ?? null, ask: asks[0]?.[0] ?? null, bs: bids[0]?.[1] ?? null, as: asks[0]?.[1] ?? null,
    last: amt(md.lastTradePx), state: md.state || null, t: Math.floor(Date.now() / 1000) };
}

export const pmUrl = slug => `https://polymarket.us/market/${slug}`;
