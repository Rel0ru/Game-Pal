// Research-driven live signals evaluated on the hot Kalshi set with live quotes (real asks, not last trades).
import { kalshiFee } from '../lib/fees.js';

export function horizonBucket(ttcS) {
  if (ttcS <= 0) return null;
  if (ttcS <= 1800) return '10m';
  if (ttcS <= 3 * 3600) return '1h';
  if (ttcS <= 12 * 3600) return '6h';
  if (ttcS <= 84 * 3600) return '1d';
  return '7d';
}
// Time to the moment the outcome is expected (early-close markets close when the event happens).
export function timeToClose(m, now) {
  const c = m.close || Infinity, e = m.exp && m.exp > now ? m.exp : Infinity;
  return Math.min(c, m.early ? e : Infinity) - now;
}
export function surfaceQ(model, cat, h, price) {
  const b = Math.min(19, Math.max(0, Math.floor(price * 100 / 5)));
  const cell = model?.surface?.[cat || 'Other']?.[h]?.[b];
  return cell ? cell[0] : model?.global?.[b] ?? null;
}

const N = 10;
export function calSurface(markets, model, now, { minEdge = 0.03 } = {}) {
  if (!model) return [];
  const out = [];
  for (const m of markets) {
    if (!(m.yb > 0) || !(m.ya > 0) || m.ya >= 1) continue;
    const ttc = timeToClose(m, now), h = horizonBucket(ttc);
    if (!h || !model.live_horizons.includes(h)) continue;
    const mid = (m.yb + m.ya) / 2, q = surfaceQ(model, m.cat, h, mid);
    if (q == null) continue;
    const noAsk = +(1 - m.yb).toFixed(4);
    const eYes = q - m.ya - kalshiFee(m.ya, N, m.mult) / N;
    const eNo = (1 - q) - noAsk - kalshiFee(noAsk, N, m.mult) / N;
    const side = eYes >= eNo ? 'yes' : 'no', e = Math.max(eYes, eNo), px = side === 'yes' ? m.ya : noAsk;
    const avail = side === 'yes' ? m.yas : m.ybs;
    if (e < minEdge || !(avail >= 1)) continue;
    const size = Math.min(N, Math.floor(avail));
    const fee = kalshiFee(px, size, m.mult);
    out.push({ sig: 'CAL-SURFACE', event: m.e, series: m.s, title: m.etitle ? `${m.etitle} — ${m.sub || m.t}` : (m.sub || m.t), cat: m.cat, close: m.close,
      legs: [{ venue: 'kalshi', market: m.t, side, price: px, fee }], size, cost: +(px * size + fee).toFixed(4), modelP: side === 'yes' ? q : 1 - q,
      edge: +(e * size).toFixed(4), perContract: +e.toFixed(4), context: { h, ttc: Math.round(ttc), mid, q } });
  }
  return out.sort((a, b) => b.perContract - a.perContract);
}

// LATE-FAV needs the age of the last trade; `ages` maps ticker -> seconds since the last trade (looked up by Core).
export function lateFavCandidates(markets, now) {
  return markets.filter(m => { const ttc = timeToClose(m, now); return ttc > 1200 && ttc <= 3 * 3600 && m.yb > 0 && m.ya > 0 && m.ya < 1 && ((m.yb + m.ya) / 2 >= 0.6 || (m.yb + m.ya) / 2 <= 0.4); });
}
export function lateFav(markets, ages, model, now) {
  const thr = model?.stale_age_q80_s?.['1h'] ?? 36000, out = [];
  for (const m of markets) {
    const age = ages[m.t]; if (age == null || age < thr) continue;
    const mid = (m.yb + m.ya) / 2, side = mid >= 0.6 ? 'yes' : 'no';
    const px = side === 'yes' ? m.ya : +(1 - m.yb).toFixed(4), avail = side === 'yes' ? m.yas : m.ybs;
    if (!(avail >= 1) || px >= 0.99) continue;
    const size = Math.min(N, Math.floor(avail)), fee = kalshiFee(px, size, m.mult);
    out.push({ sig: 'LATE-FAV', event: m.e, series: m.s, title: m.etitle ? `${m.etitle} — ${m.sub || m.t}` : (m.sub || m.t), cat: m.cat, close: m.close,
      legs: [{ venue: 'kalshi', market: m.t, side, price: px, fee }], size, cost: +(px * size + fee).toFixed(4), modelP: null,
      edge: null, perContract: null, context: { ageS: age, ttc: Math.round(timeToClose(m, now)), mid } });
  }
  return out;
}
