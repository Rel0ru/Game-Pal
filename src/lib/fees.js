// Trading costs, per venue. Prices are dollars in [0, 1]. Every edge in the app is computed net of these.
//
// Kalshi (docs.kalshi.com/getting_started/fee_rounding): taker fee = 0.07 * fee_multiplier * C * P * (1 - P),
// rounded up to $0.000001, and a direct member's balance is aligned to $0.0001, so we round the order's fee up
// to $0.0001. Series with fee_type "quadratic" charge no maker fee; "quadratic_with_maker_fees" charge makers
// 0.0175 * multiplier (we only model taker entries for signals, so maker fees appear only in paper fills).
//
// Polymarket US (docs.polymarket.us/fees): fee = Θ * C * p * (1 - p), rounded per fill to the cent (half-even).
// Hand trades on the app pay the volume tier; Tier 1 (< $10k trailing 30-day taker volume) is Θ = 0.11. The API
// rate Θ = 0.0695 with a 70% rebate is API-only and ends 2026-12-31, so no signal is allowed to depend on it.

export const KALSHI_TAKER = 0.07;
export const KALSHI_MAKER = 0.0175;
export const PM_THETA_APP_T1 = 0.11;
export const PM_THETA_API = 0.0695;

const ceilTo = (x, step) => { const k = Math.ceil(x / step - 1e-9); return +(k * step).toFixed(6); };

export function kalshiFee(p, contracts = 1, multiplier = 1, maker = false, makerFees = false) {
  if (maker && !makerFees) return 0;
  const rate = (maker ? KALSHI_MAKER : KALSHI_TAKER) * (multiplier ?? 1);
  return ceilTo(rate * contracts * p * (1 - p), 0.0001);
}

export function roundHalfEvenCents(x) {
  const c = x * 100, f = Math.floor(c), d = c - f;
  const eps = 1e-9;
  const k = d > 0.5 + eps ? f + 1 : d < 0.5 - eps ? f : (f % 2 === 0 ? f : f + 1);
  return +(k / 100).toFixed(2);
}

export function pmFee(p, contracts = 1, theta = PM_THETA_APP_T1) {
  return roundHalfEvenCents(theta * contracts * p * (1 - p));
}

// Cost to buy `contracts` of one leg at `price`, fee included.
export function legCost(venue, price, contracts, opts = {}) {
  const fee = venue === 'kalshi' ? kalshiFee(price, contracts, opts.multiplier ?? 1) : pmFee(price, contracts, opts.theta ?? PM_THETA_APP_T1);
  return { notional: price * contracts, fee, total: price * contracts + fee };
}
