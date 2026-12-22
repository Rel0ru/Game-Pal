// The number an alert shows, fitted and tested in research/blend.py:
//  1. history: how often a player in this spot went on to clear the line (the play-by-play model)
//  2. blended with the current price, because the price is usually closer when the two disagree. Quarterback rushing
//     has its own blend: there, history beats the price
//  3. the claimed gap over the ask is cut to the share past flags really delivered (`keep`)
import { logit } from './model.js';
export const RULE = { minAsk: 0.02, maxAsk: 0.95, maxSpread: 0.10, steady: 0.03, holdS: 60 };
export const segment = (kind, pos) => ((kind === 'RUYD' || kind === 'CAR') && pos === 0 ? 'QBRUN' : kind);
// p: anchored model, pRaw: plain model, mid: YES mid price. null when the model adds nothing to the price (game lines)
export function blendYes(coef, p, pRaw, mid) {
  if (!coef) return null; const [a, b, c] = coef;
  return 1 / (1 + Math.exp(-(a + b * logit(mid) + c * (logit(p) + logit(pRaw)) / 2)));
}
export const honest = (blend, ask, keep) => (blend > ask ? ask + keep * (blend - ask) : blend);
// Both buyable sides of one market. q: {yb, ya, ybs, yas}
export function sides(yes, q, keep) {
  const out = [], add = (side, ask, size, blend) => { if (ask > 0 && ask < 1) out.push({ side, ask, size, blend, gap: blend - ask, chance: honest(blend, ask, keep) }); };
  add('yes', q.ya, q.yas, yes); add('no', q.yb > 0 ? +(1 - q.yb).toFixed(4) : 0, q.ybs, 1 - yes);
  return out;
}
export const wantsAlert = (gap, half, blend) => gap >= blend.pushGap || (half && gap >= blend.halfGap);
