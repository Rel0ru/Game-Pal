// What the Live page and the phone show: the bet, the chance it hits and what it pays, always at the newest price.
// A card goes up when its flag is confirmed on a fresh order book, and comes down when the price stops being good:
//  - its blended gap is under `leave`. Half of 5 points is still more than Kalshi's largest fee, so a card on show always
//    has a chance that beats its cost. The bar to go up is higher (8 points for a minute), which stops flicker.
//  - its side got more than 3 cents cheaper within a minute: traders saw something the box score doesn't have yet.
import { RULE, blendYes, sides } from './chance.js';
import { noun } from './markets.js';
export const CARD = { leave: 0.05, max: 5, grace: 30, quoteMs: 3000 };
// The multiple on Kalshi's order screen: $1 a contract over its price plus the fee, 0.07 x price x (1 - price).
// mult: the series' fee_multiplier.
export const pays = (ask, mult = 1) => 1 / (ask + 0.07 * mult * ask * (1 - ask));
export const times = x => `${x.toFixed(2)}x`;
export const stat = m => `${m.line}+ ${noun(m.kind, m.line)}`;
export const buyable = q => !!q && ['active', 'open'].includes(q.status) && q.ya > 0 && q.ya < 1 && q.ya - q.yb <= RULE.maxSpread;   // a real two-sided price

// One card at one quote: {ask, chance}, or null when it isn't good now. u: {side, coef, p, pRaw, h: [[ts, YES mid], ...]}
export function price(u, q, t, keep, hold = RULE.holdS) {
  if (!buyable(q)) return null; const mid = (q.ya + q.yb) / 2, own = x => (u.side === 'yes' ? x : 1 - x);
  const s = sides(blendYes(u.coef, u.p, u.pRaw, mid), q, keep).find(x => x.side === u.side);
  if (!s || s.ask < RULE.minAsk || s.ask > RULE.maxAsk || s.gap < CARD.leave) return null;
  if (u.h.some(([ts, m]) => t - ts <= hold && own(m) - own(mid) > RULE.steady + 1e-9)) return null;
  return { ask: s.ask, chance: s.chance };
}
// The likeliest line for each player and stat, then the few likeliest of all. cards: [{pk, kind, id, chance, ...}]
export function pick(cards, max = CARD.max) {
  const by = new Map(), first = (a, b) => b.chance - a.chance || (a.id < b.id ? -1 : 1);
  for (const c of [...cards].sort(first)) { const k = `${c.pk}|${c.kind}`; if (!by.has(k)) by.set(k, c); }
  return [...by.values()].slice(0, max);
}
// "Woody Marks" / "60+ rushing yards, YES, 33%, pays 3.18x". The name is the title because phones cut long titles short.
export const alertNote = ({ m, side, chance, ask, mult }) => ({ title: m.name, body: `${stat(m)}, ${side.toUpperCase()}, ${Math.round(chance * 100)}%, pays ${times(pays(ask, mult))}` });
