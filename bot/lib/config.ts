/** Paper only. Live order endpoints are not implemented. */
export const TRADING_MODE = "paper" as const;

/** $1,000. */
export const STARTING_CASH_CENTS = 100_000;

export const MAX_CONTRACTS_PER_ORDER = 100;
export const MAX_CONTRACTS_PER_MARKET_SIDE = 500;
/** Worst-case buy notional at the limit price, excluding fees. $50. */
export const MAX_WORST_CASE_BUY_NOTIONAL_CENTS = 5_000;
export const MIN_LIMIT_PRICE_CENTS = 1;
export const MAX_LIMIT_PRICE_CENTS = 99;
export const MAX_TRADE_HISTORY = 50;

/**
 * Approximate Kalshi taker fee in cents: ceil(0.07 * C * P * (1 - P) * 100),
 * where P is the trade price in dollars. Verify this against Kalshi's current
 * fee schedule before treating it as the exchange's actual charge.
 */
export function takerFeeCents(contracts: number, priceCents: number): number {
  if (contracts <= 0 || priceCents <= 0 || priceCents >= 100) return 0;
  const numerator = 7 * contracts * priceCents * (100 - priceCents);
  return Math.ceil(numerator / 10_000);
}

export function formatDollars(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${sign}$${whole}.${frac}`;
}
