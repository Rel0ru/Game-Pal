// Order-book helpers shared by paper trading. Levels are [price, qty] in dollars and contracts.
import { num } from './util.js';

// Kalshi /markets/{t}/orderbook -> asks for YES and NO. A YES ask at p is a NO bid at 1 - p, and vice versa.
export function kalshiBook(ob) {
  const o = ob?.orderbook_fp || ob?.orderbook || {};
  const lv = xs => (xs || []).map(([p, q]) => [num(p), num(q)]).filter(x => x[0] != null && x[1] > 0);
  const yesBids = lv(o.yes_dollars || o.yes).sort((a, b) => b[0] - a[0]);
  const noBids = lv(o.no_dollars || o.no).sort((a, b) => b[0] - a[0]);
  return {
    yesAsks: noBids.map(([p, q]) => [+(1 - p).toFixed(4), q]),
    noAsks: yesBids.map(([p, q]) => [+(1 - p).toFixed(4), q]),
    yesBids, noBids,
  };
}

// Walk ask levels to buy up to `qty` contracts at prices no worse than `limit`. Returns {qty, avg, levels}.
export function walk(asks, qty, limit) {
  let got = 0, cost = 0;
  for (const [p, q] of asks) {
    if (p > limit + 1e-9 || got >= qty) break;
    const take = Math.min(q, qty - got); got += take; cost += take * p;
  }
  return { qty: got, avg: got ? cost / got : null, notional: cost };
}
