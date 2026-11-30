import {
  MAX_CONTRACTS_PER_MARKET_SIDE,
  MAX_CONTRACTS_PER_ORDER,
  MAX_LIMIT_PRICE_CENTS,
  MAX_TRADE_HISTORY,
  MAX_WORST_CASE_BUY_NOTIONAL_CENTS,
  MIN_LIMIT_PRICE_CENTS,
  STARTING_CASH_CENTS,
  takerFeeCents,
} from "./config.js";

export type Side = "yes" | "no";
export type Action = "buy" | "sell";

export type BookLevel = {
  priceCents: number;
  contracts: number;
};

export type OrderBook = {
  yesBids: BookLevel[];
  noBids: BookLevel[];
};

export type OrderRequest = {
  ticker: string;
  side: Side;
  action: Action;
  contracts: number;
  limitPriceCents: number;
};

export type FillLevel = {
  priceCents: number;
  contracts: number;
  feeCents: number;
};

export type Fill = {
  contracts: number;
  notionalCents: number;
  feeCents: number;
  vwapCents: number | null;
  levels: FillLevel[];
};

export type Position = {
  ticker: string;
  side: Side;
  contracts: number;
  costBasisCents: number;
};

export type TradeRecord = {
  clientOrderId: string;
  ticker: string;
  side: Side;
  action: Action;
  contracts: number;
  vwapCents: number;
  feeCents: number;
  cashDeltaCents: number;
  realizedPnlCents: number;
  at: string;
};

export type Account = {
  cashCents: number;
  realizedPnlCents: number;
  positions: Position[];
  trades: TradeRecord[];
};

export type Quote = {
  yesBidCents: number | null;
  noBidCents: number | null;
  yesAskCents: number | null;
  noAskCents: number | null;
  spreadCents: number | null;
};

export function emptyAccount(): Account {
  return {
    cashCents: STARTING_CASH_CENTS,
    realizedPnlCents: 0,
    positions: [],
    trades: [],
  };
}

export function quotesFromBook(book: OrderBook): Quote {
  const yesBidCents = topPrice(book.yesBids);
  const noBidCents = topPrice(book.noBids);
  const yesAskCents = noBidCents == null ? null : 100 - noBidCents;
  const noAskCents = yesBidCents == null ? null : 100 - yesBidCents;
  const spreadCents =
    yesBidCents != null && yesAskCents != null ? yesAskCents - yesBidCents : null;
  return { yesBidCents, noBidCents, yesAskCents, noAskCents, spreadCents };
}

export function topLevels(levels: BookLevel[], count: number): BookLevel[] {
  return descending(levels).slice(0, count);
}

export function orderLimits(order: OrderRequest): { ok: true } | { ok: false; reason: string } {
  if (!Number.isInteger(order.contracts) || order.contracts < 1 || order.contracts > MAX_CONTRACTS_PER_ORDER) {
    return { ok: false, reason: `contracts must be an integer from 1 to ${MAX_CONTRACTS_PER_ORDER}` };
  }
  if (
    !Number.isInteger(order.limitPriceCents) ||
    order.limitPriceCents < MIN_LIMIT_PRICE_CENTS ||
    order.limitPriceCents > MAX_LIMIT_PRICE_CENTS
  ) {
    return {
      ok: false,
      reason: `limit price must be an integer from ${MIN_LIMIT_PRICE_CENTS} to ${MAX_LIMIT_PRICE_CENTS} cents`,
    };
  }
  if (order.action === "buy") {
    const notional = order.contracts * order.limitPriceCents;
    if (notional > MAX_WORST_CASE_BUY_NOTIONAL_CENTS) {
      return {
        ok: false,
        reason: `buy notional ${notional} cents exceeds ${MAX_WORST_CASE_BUY_NOTIONAL_CENTS} cents`,
      };
    }
  }
  return { ok: true };
}

export function validateOrder(
  account: Account,
  order: OrderRequest,
): { ok: true } | { ok: false; reason: string } {
  const limits = orderLimits(order);
  if (!limits.ok) return limits;
  if (order.action === "buy") {
    const held = positionOf(account, order.ticker, order.side)?.contracts ?? 0;
    if (held + order.contracts > MAX_CONTRACTS_PER_MARKET_SIDE) {
      return {
        ok: false,
        reason: `position would exceed ${MAX_CONTRACTS_PER_MARKET_SIDE} contracts on this side`,
      };
    }
  } else {
    const held = positionOf(account, order.ticker, order.side)?.contracts ?? 0;
    if (order.contracts > held) {
      return { ok: false, reason: "cannot sell more contracts than held" };
    }
  }
  return { ok: true };
}

/**
 * IOC fill. Buying Yes lifts No bids (Yes ask = 100 - No bid) and buying No
 * lifts Yes bids. Selling hits that side's bids. Levels may arrive in any order.
 */
export function simulateFill(book: OrderBook, order: OrderRequest): Fill {
  const source = order.action === "buy"
    ? order.side === "yes" ? book.noBids : book.yesBids
    : order.side === "yes" ? book.yesBids : book.noBids;
  const levels: FillLevel[] = [];
  let remaining = order.contracts;
  let notionalCents = 0;
  let feeCents = 0;
  for (const level of descending(source)) {
    if (remaining <= 0) break;
    const priceCents = order.action === "buy" ? 100 - level.priceCents : level.priceCents;
    const crosses = order.action === "buy"
      ? priceCents <= order.limitPriceCents
      : priceCents >= order.limitPriceCents;
    if (!crosses) continue;
    const contracts = Math.min(remaining, Math.floor(level.contracts));
    if (contracts < 1) continue;
    const fee = takerFeeCents(contracts, priceCents);
    levels.push({ priceCents, contracts, feeCents: fee });
    notionalCents += priceCents * contracts;
    feeCents += fee;
    remaining -= contracts;
  }
  const contracts = order.contracts - remaining;
  return {
    contracts,
    notionalCents,
    feeCents,
    vwapCents: contracts > 0 ? Math.round(notionalCents / contracts) : null,
    levels,
  };
}

export function applyFill(
  account: Account,
  order: OrderRequest,
  fill: Fill,
  meta: { clientOrderId: string; at: string },
): { ok: true; account: Account; trade: TradeRecord } | { ok: false; reason: string } {
  if (fill.contracts < 1) return { ok: false, reason: "nothing filled" };
  const check = validateOrder(account, { ...order, contracts: fill.contracts });
  if (!check.ok) return check;
  const position = positionOf(account, order.ticker, order.side);
  if (order.action === "buy") {
    const cost = fill.notionalCents + fill.feeCents;
    if (account.cashCents < cost) return { ok: false, reason: "insufficient cash" };
    const nextPosition: Position = {
      ticker: order.ticker,
      side: order.side,
      contracts: (position?.contracts ?? 0) + fill.contracts,
      costBasisCents: (position?.costBasisCents ?? 0) + cost,
    };
    const trade: TradeRecord = {
      clientOrderId: meta.clientOrderId,
      ticker: order.ticker,
      side: order.side,
      action: "buy",
      contracts: fill.contracts,
      vwapCents: fill.vwapCents ?? order.limitPriceCents,
      feeCents: fill.feeCents,
      cashDeltaCents: -cost,
      realizedPnlCents: 0,
      at: meta.at,
    };
    return { ok: true, account: withTrade(account, nextPosition, trade, account.cashCents - cost, account.realizedPnlCents), trade };
  }
  const held = position?.contracts ?? 0;
  if (!position || fill.contracts > held) {
    return { ok: false, reason: "cannot sell more contracts than held" };
  }
  const released = fill.contracts === held
    ? position.costBasisCents
    : Math.round((position.costBasisCents * fill.contracts) / held);
  const proceeds = fill.notionalCents - fill.feeCents;
  const realized = proceeds - released;
  const remaining = held - fill.contracts;
  const nextPosition: Position | null = remaining === 0
    ? null
    : {
        ticker: order.ticker,
        side: order.side,
        contracts: remaining,
        costBasisCents: position.costBasisCents - released,
      };
  const trade: TradeRecord = {
    clientOrderId: meta.clientOrderId,
    ticker: order.ticker,
    side: order.side,
    action: "sell",
    contracts: fill.contracts,
    vwapCents: fill.vwapCents ?? order.limitPriceCents,
    feeCents: fill.feeCents,
    cashDeltaCents: proceeds,
    realizedPnlCents: realized,
    at: meta.at,
  };
  return {
    ok: true,
    account: withTrade(account, nextPosition, trade, account.cashCents + proceeds, account.realizedPnlCents + realized),
    trade,
  };
}

export type Mark = {
  ticker: string;
  yesBidCents: number | null;
  noBidCents: number | null;
};

export type MarkedPosition = Position & {
  bidCents: number | null;
  marketValueCents: number;
  unrealizedPnlCents: number;
};

export type MarkedAccount = {
  cashCents: number;
  realizedPnlCents: number;
  unrealizedPnlCents: number;
  equityCents: number;
  positions: MarkedPosition[];
};

export function markToMarket(account: Account, marks: Mark[]): MarkedAccount {
  const byTicker = new Map(marks.map((mark) => [mark.ticker, mark]));
  const positions = account.positions.map((position) => {
    const mark = byTicker.get(position.ticker);
    const bidCents = mark == null
      ? null
      : position.side === "yes" ? mark.yesBidCents : mark.noBidCents;
    const marketValueCents = bidCents == null ? 0 : bidCents * position.contracts;
    return {
      ...position,
      bidCents,
      marketValueCents,
      unrealizedPnlCents: marketValueCents - position.costBasisCents,
    };
  });
  const unrealizedPnlCents = positions.reduce((sum, position) => sum + position.unrealizedPnlCents, 0);
  const equityCents = account.cashCents + positions.reduce((sum, position) => sum + position.marketValueCents, 0);
  return {
    cashCents: account.cashCents,
    realizedPnlCents: account.realizedPnlCents,
    unrealizedPnlCents,
    equityCents,
    positions,
  };
}

export function positionOf(account: Account, ticker: string, side: Side): Position | undefined {
  return account.positions.find((position) => position.ticker === ticker && position.side === side);
}

function withTrade(
  account: Account,
  nextPosition: Position | null,
  trade: TradeRecord,
  cashCents: number,
  realizedPnlCents: number,
): Account {
  const positions = account.positions.filter(
    (position) => !(position.ticker === trade.ticker && position.side === trade.side),
  );
  if (nextPosition) positions.push(nextPosition);
  return {
    cashCents,
    realizedPnlCents,
    positions,
    trades: [...account.trades, trade].slice(-MAX_TRADE_HISTORY),
  };
}

function descending(levels: BookLevel[]): BookLevel[] {
  return [...levels]
    .filter((level) => level.contracts >= 1 && level.priceCents >= 1 && level.priceCents <= 99)
    .sort((a, b) => b.priceCents - a.priceCents || b.contracts - a.contracts);
}

function topPrice(levels: BookLevel[]): number | null {
  const best = descending(levels)[0];
  return best ? best.priceCents : null;
}
