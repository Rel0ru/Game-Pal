// Guaranteed-payoff structures, computed from top-of-book quotes at a reference size, net of taker fees.
// Every function returns null when there is no positive edge, or an opportunity object:
//   { kind, legs: [{venue, market, side, price, size}], cost, payoffMin, edge (= payoffMin - cost), perContract, size }
// Prices are dollars. "YES ask" buys YES; buying NO costs (1 - YES bid) on both venues.
import { kalshiFee, pmFee, PM_THETA_APP_T1 } from '../lib/fees.js';

const fee = (venue, price, n, o = {}) => (venue === 'kalshi' ? kalshiFee(price, n, o.mult ?? 1) : pmFee(price, n, o.theta ?? PM_THETA_APP_T1));
const ok = x => typeof x === 'number' && isFinite(x);

function finish(kind, legs, n, payoffMinPerSet, extra = {}) {
  const cost = legs.reduce((a, l) => a + l.price * n + l.fee, 0);
  const payoffMin = payoffMinPerSet * n;
  const edge = payoffMin - cost;
  if (!(edge > 1e-9)) return null;
  return { kind, legs, size: n, cost: +cost.toFixed(4), payoffMin: +payoffMin.toFixed(4), edge: +edge.toFixed(4), perContract: +(edge / n).toFixed(5), roi: +(edge / cost).toFixed(4), ...extra };
}

// Mutually exclusive outcomes (at most one YES): buying NO on any subset S pays at least |S| - 1.
// Profit = sum over S of (yesBid - fee) - 1, so S is every leg whose YES bid beats its own NO-side fee.
export function mutexNoBasket(markets, { n = 10, mult = 1 } = {}) {
  const legs = [];
  for (const m of markets) {
    if (!ok(m.yb) || m.yb <= 0) continue;
    const noPx = +(1 - m.yb).toFixed(4);
    const f = fee('kalshi', noPx, n, { mult });
    if (m.yb * n - f > 0) legs.push({ venue: 'kalshi', market: m.t, side: 'no', price: noPx, fee: f, avail: m.ybs ?? null });
  }
  if (legs.length < 2) return null;
  const size = Math.min(n, ...legs.map(l => l.avail ?? n));
  if (size < n && size >= 1) return mutexNoBasket(markets, { n: Math.floor(size), mult });
  return finish('mutex_no_basket', legs, n, legs.length - 1);
}

// Exhaustive and mutually exclusive (exactly one YES): buying YES on every outcome pays exactly 1.
export function exhaustiveYesBasket(markets, { n = 10, mult = 1 } = {}) {
  if (markets.length < 2 || markets.some(m => !ok(m.ya) || m.ya <= 0 || m.ya >= 1)) return null;
  const legs = markets.map(m => ({ venue: 'kalshi', market: m.t, side: 'yes', price: m.ya, fee: fee('kalshi', m.ya, n, { mult }), avail: m.yas ?? null }));
  const size = Math.min(n, ...legs.map(l => l.avail ?? n));
  if (size < n && size >= 1) return exhaustiveYesBasket(markets, { n: Math.floor(size), mult });
  return finish('exhaustive_yes_basket', legs, n, 1);
}

// Threshold ladder on one underlying at one time. For "above X" contracts P(above X) cannot rise with X:
// if YES bid(above X2) exceeds YES ask(above X1) for X1 < X2, buy YES(X1) + NO(X2), which pays at least 1.
// For "below X" contracts the order flips.
export function ladderViolations(markets, { n = 10, mult = 1 } = {}) {
  const out = [];
  // One ladder per underlying: spread events hold one ladder per team ("PITT3", "WVU4"), so markets are keyed by the
  // letter stem of their ticker suffix ("PITT", "WVU", "T" for "T62.4999").
  const groups = new Map();
  const add = (dir, m, k) => { const key = dir + '|' + (m.u ?? underlyingKey(m.t)); if (!groups.has(key)) groups.set(key, []); groups.get(key).push({ ...m, k }); };
  for (const m of markets) {
    // one-sided thresholds only: the opposite bound must be empty
    if ((m.st === 'greater' || m.st === 'greater_or_equal') && ok(m.fl) && !ok(m.cap)) add('above', m, m.fl);
    else if ((m.st === 'less' || m.st === 'less_or_equal') && ok(m.cap) && !ok(m.fl)) add('below', m, m.cap);
  }
  for (const [key, g] of groups) {
    const dir = key.split('|')[0];
    g.sort((a, b) => a.k - b.k);
    for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
      const lo = g[i], hi = g[j];
      if (lo.k === hi.k) continue;
      // above: YES(lo) is the "more likely" contract; below: YES(hi) is.
      const likely = dir === 'above' ? lo : hi, unlikely = dir === 'above' ? hi : lo;
      if (!ok(likely.ya) || !ok(unlikely.yb) || likely.ya <= 0 || unlikely.yb <= 0) continue;
      if (unlikely.yb <= likely.ya) continue;
      const noPx = +(1 - unlikely.yb).toFixed(4);
      const size = Math.max(1, Math.floor(Math.min(n, likely.yas ?? n, unlikely.ybs ?? n)));
      const legs = [
        { venue: 'kalshi', market: likely.t, side: 'yes', price: likely.ya, fee: fee('kalshi', likely.ya, size, { mult }) },
        { venue: 'kalshi', market: unlikely.t, side: 'no', price: noPx, fee: fee('kalshi', noPx, size, { mult }) },
      ];
      const r = finish('ladder_violation', legs, size, 1, { dir, strikes: [lo.k, hi.k] });
      if (r) out.push(r);
    }
  }
  return out.sort((a, b) => b.edge - a.edge);
}

// One proposition on both venues. k: Kalshi quote {t, yb, ya, ybs, yas}; p: Polymarket US quote for the same
// YES side {slug, bid, ask, bs, as}. Two ways to lock $1: YES on Kalshi + NO on PM, or NO on Kalshi + YES on PM.
export function crossVenue(k, p, { n = 10, mult = 1, theta = PM_THETA_APP_T1 } = {}) {
  const out = [];
  if (ok(k.ya) && ok(p.bid) && k.ya > 0 && p.bid > 0) {
    const noPx = +(1 - p.bid).toFixed(4);
    const size = Math.max(1, Math.floor(Math.min(n, k.yas ?? n, p.bs ?? n)));
    const r = finish('cross_venue', [
      { venue: 'kalshi', market: k.t, side: 'yes', price: k.ya, fee: fee('kalshi', k.ya, size, { mult }) },
      { venue: 'pmus', market: p.slug, side: 'no', price: noPx, fee: fee('pmus', noPx, size, { theta }) },
    ], size, 1, { dir: 'k_yes_pm_no' });
    if (r) out.push(r);
  }
  if (ok(k.yb) && ok(p.ask) && k.yb > 0 && p.ask > 0) {
    const noPx = +(1 - k.yb).toFixed(4);
    const size = Math.max(1, Math.floor(Math.min(n, k.ybs ?? n, p.as ?? n)));
    const r = finish('cross_venue', [
      { venue: 'kalshi', market: k.t, side: 'no', price: noPx, fee: fee('kalshi', noPx, size, { mult }) },
      { venue: 'pmus', market: p.slug, side: 'yes', price: p.ask, fee: fee('pmus', p.ask, size, { theta }) },
    ], size, 1, { dir: 'k_no_pm_yes' });
    if (r) out.push(r);
  }
  return out;
}

// Last ticker segment without its trailing number ("KXBTC-25DEC31-T100000.5" -> "T"). A manual scan, because
// /[\d.]+$/ restarts at every digit or dot and is quadratic on long runs of them.
export const underlyingKey = t => {
  const s = String(t || '').split('-').pop();
  let i = s.length;
  while (i > 0 && ((s[i - 1] >= '0' && s[i - 1] <= '9') || s[i - 1] === '.')) i--;
  return s.slice(0, i);
};

// Is a set of bracket markets ("between", plus open tails) a complete partition of the line?
export function isCompleteBracketSet(markets) {
  const lowTail = markets.filter(m => (m.st === 'less' || m.st === 'less_or_equal') && !ok(m.fl));
  const highTail = markets.filter(m => (m.st === 'greater' || m.st === 'greater_or_equal') && !ok(m.cap));
  const mids = markets.filter(m => m.st === 'between' || m.st === 'exact').sort((a, b) => a.fl - b.fl);
  if (lowTail.length !== 1 || highTail.length !== 1 || !mids.length) return false;
  if (mids.length + 2 !== markets.length) return false;
  // contiguous: each bracket starts where the previous one ends (allowing integer-unit brackets like 71-72, 73-74)
  const step = (a, b) => b.fl - a.cap;
  const edges = [lowTail[0].cap, ...mids.flatMap(m => [m.fl, m.cap]), highTail[0].fl];
  if (edges.some(x => !ok(x))) return false;
  const gapUnit = mids.length > 1 ? step(mids[0], mids[1]) : (mids[0].fl - lowTail[0].cap);
  if (!(gapUnit >= 0 && gapUnit <= 1.0001)) return false;
  for (let i = 1; i < mids.length; i++) if (Math.abs(step(mids[i - 1], mids[i]) - gapUnit) > 1e-6) return false;
  // tails may abut the first/last bracket exactly ("below 2" then "exactly 2") or one unit apart ("70 or below", "71-72")
  const tailOk = g => Math.abs(g) <= 1e-6 || Math.abs(g - gapUnit) <= 1e-6 || Math.abs(g - 1) <= 1e-6;
  return tailOk(mids[0].fl - lowTail[0].cap) && tailOk(highTail[0].fl - mids[mids.length - 1].cap);
}
