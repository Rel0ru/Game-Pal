// Hard limits for automated orders (paper now, live only after the user approves it). All amounts in USD.
// The user can change every limit and the kill switch from the app (admin token required).
export const DEFAULT_LIMITS = {
  perOrderUsd: 5,         // max cost (price x contracts + fees) of one order group
  dailyLossUsd: 15,       // stop opening positions once today's settled loss + open positions marked at the bid reach this (ET day)
  exposureUsd: 50,        // max total cost of open positions
  maxOrdersPerHour: 30,
  killSwitch: false,      // blocks every new order, paper and live
};

const ET = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
export const etDay = (s = Date.now() / 1000) => ET.format(new Date(s * 1000));

export function sanitizeLimits(input, current = DEFAULT_LIMITS) {
  const out = { ...current };
  const posNum = (v, max) => { const n = Number(v); return isFinite(n) && n >= 0 && n <= max ? n : null; };
  if ('perOrderUsd' in input) { const v = posNum(input.perOrderUsd, 10000); if (v !== null) out.perOrderUsd = v; }
  if ('dailyLossUsd' in input) { const v = posNum(input.dailyLossUsd, 100000); if (v !== null) out.dailyLossUsd = v; }
  if ('exposureUsd' in input) { const v = posNum(input.exposureUsd, 1000000); if (v !== null) out.exposureUsd = v; }
  if ('maxOrdersPerHour' in input) { const v = posNum(input.maxOrdersPerHour, 10000); if (v !== null) out.maxOrdersPerHour = Math.floor(v); }
  if ('killSwitch' in input) out.killSwitch = input.killSwitch === true || input.killSwitch === 'true';
  return out;
}

// order: {costUsd}; state: {exposureUsd, todayPnlUsd (realized + open marks, negative = loss), ordersLastHour}
export function checkOrder(order, state, limits) {
  const reasons = [];
  if (limits.killSwitch) reasons.push('kill switch is on');
  if (!(order.costUsd > 0)) reasons.push('order has no cost');
  if (order.costUsd > limits.perOrderUsd + 1e-9) reasons.push(`order cost $${order.costUsd.toFixed(2)} > per-order limit $${limits.perOrderUsd}`);
  if (state.exposureUsd + order.costUsd > limits.exposureUsd + 1e-9) reasons.push(`exposure would be $${(state.exposureUsd + order.costUsd).toFixed(2)} > limit $${limits.exposureUsd}`);
  if (-state.todayPnlUsd >= limits.dailyLossUsd - 1e-9) reasons.push(`today's loss $${(-state.todayPnlUsd).toFixed(2)} reached the daily limit $${limits.dailyLossUsd}`);
  if (state.ordersLastHour >= limits.maxOrdersPerHour) reasons.push(`${state.ordersLastHour} orders in the last hour (limit ${limits.maxOrdersPerHour})`);
  return { ok: reasons.length === 0, reasons };
}

// How many contracts fit under the per-order cap for a multi-leg group whose per-set cost is `perSet`.
export function sizeForLimit(perSet, wanted, limits) { return Math.max(0, Math.min(wanted, Math.floor((limits.perOrderUsd + 1e-9) / perSet))); }
