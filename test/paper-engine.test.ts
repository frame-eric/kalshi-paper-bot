import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_TRADE_HISTORY, takerFeeCents } from "../bot/lib/config.js";
import {
  applyFill,
  emptyAccount,
  markToMarket,
  simulateFill,
  validateOrder,
  type Account,
  type OrderBook,
  type OrderRequest,
} from "../bot/lib/paper-engine.js";

const book: OrderBook = {
  yesBids: [
    { priceCents: 30, contracts: 4 },
    { priceCents: 46, contracts: 6 },
  ],
  noBids: [
    { priceCents: 50, contracts: 10 },
    { priceCents: 55, contracts: 8 },
  ],
};

function buyYes(contracts: number, limitPriceCents: number): OrderRequest {
  return { ticker: "KXFED-TEST", side: "yes", action: "buy", contracts, limitPriceCents };
}

describe("taker fee", () => {
  it("ceil(0.07 * C * P * (1-P) * 100)", () => {
    assert.equal(takerFeeCents(1, 50), 2);
    assert.equal(takerFeeCents(10, 40), 17);
    assert.equal(takerFeeCents(10, 50), 18);
    assert.equal(takerFeeCents(0, 50), 0);
  });
});

describe("simulateFill", () => {
  it("walks the opposite book from the best ask and sums per-level fees", () => {
    const fill = simulateFill(book, buyYes(12, 50));
    assert.equal(fill.contracts, 12);
    assert.deepEqual(fill.levels.map((level) => [level.priceCents, level.contracts]), [
      [45, 8],
      [50, 4],
    ]);
    assert.equal(fill.notionalCents, 45 * 8 + 50 * 4);
    assert.equal(fill.feeCents, takerFeeCents(8, 45) + takerFeeCents(4, 50));
    assert.equal(fill.vwapCents, Math.round(fill.notionalCents / 12));
  });

  it("partially fills and cancels the rest", () => {
    const fill = simulateFill(book, buyYes(12, 45));
    assert.equal(fill.contracts, 8);
    assert.equal(fill.levels.length, 1);
    assert.equal(fill.levels[0]?.priceCents, 45);
  });

  it("sells into the same-side bid", () => {
    const fill = simulateFill(book, {
      ticker: "KXFED-TEST",
      side: "yes",
      action: "sell",
      contracts: 7,
      limitPriceCents: 46,
    });
    assert.deepEqual(fill.levels.map((level) => [level.priceCents, level.contracts]), [[46, 6]]);
  });
});

describe("risk caps", () => {
  const account = emptyAccount();

  it("rejects size, price, notional, position, and short sales", () => {
    assert.equal(validateOrder(account, buyYes(101, 10)).ok, false);
    assert.equal(validateOrder(account, buyYes(100, 51)).ok, false);
    assert.equal(validateOrder(account, buyYes(100, 50)).ok, true);
    assert.equal(validateOrder(account, buyYes(1, 0)).ok, false);
    assert.equal(validateOrder(account, buyYes(1, 100)).ok, false);
    const crowded: Account = {
      ...account,
      positions: [{ ticker: "KXFED-TEST", side: "yes", contracts: 450, costBasisCents: 1 }],
    };
    const over = validateOrder(crowded, buyYes(100, 10));
    assert.equal(over.ok, false);
    if (!over.ok) assert.match(over.reason, /500/);
    const short = validateOrder(account, { ...buyYes(1, 40), action: "sell" });
    assert.equal(short.ok, false);
    if (!short.ok) assert.match(short.reason, /cannot sell/);
  });
});

describe("applyFill", () => {
  it("rejects insufficient cash without mutating the account", () => {
    const account = { ...emptyAccount(), cashCents: 100 };
    const fill = simulateFill(book, buyYes(10, 50));
    const applied = applyFill(account, buyYes(10, 50), fill, {
      clientOrderId: "cash",
      at: "2026-11-30T00:00:00.000Z",
    });
    assert.equal(applied.ok, false);
    if (!applied.ok) assert.equal(applied.reason, "insufficient cash");
    assert.equal(account.cashCents, 100);
  });

  it("books buy cost and sell realized P&L net of fees", () => {
    const buy = simulateFill(
      { yesBids: [], noBids: [{ priceCents: 60, contracts: 10 }] },
      buyYes(10, 40),
    );
    assert.equal(buy.feeCents, 17);
    const bought = applyFill(emptyAccount(), buyYes(10, 40), buy, {
      clientOrderId: "buy",
      at: "2026-11-30T00:00:00.000Z",
    });
    assert.equal(bought.ok, true);
    if (!bought.ok) return;
    assert.equal(bought.account.cashCents, 100_000 - 400 - 17);
    assert.equal(bought.account.positions[0]?.costBasisCents, 417);

    const sell = simulateFill(
      { yesBids: [{ priceCents: 50, contracts: 10 }], noBids: [] },
      { ...buyYes(10, 50), action: "sell" },
    );
    assert.equal(sell.feeCents, 18);
    const sold = applyFill(bought.account, { ...buyYes(10, 50), action: "sell" }, sell, {
      clientOrderId: "sell",
      at: "2026-11-30T00:01:00.000Z",
    });
    assert.equal(sold.ok, true);
    if (!sold.ok) return;
    assert.equal(sold.trade.realizedPnlCents, 65);
    assert.equal(sold.account.realizedPnlCents, 65);
    assert.equal(sold.account.cashCents, 100_065);
    assert.equal(sold.account.positions.length, 0);
  });

  it("keeps a bounded trade history", () => {
    let account = emptyAccount();
    const level = { yesBids: [], noBids: [{ priceCents: 99, contracts: 1_000 }] };
    for (let i = 0; i < MAX_TRADE_HISTORY + 10; i += 1) {
      const order = buyYes(1, 1);
      const fill = simulateFill(level, order);
      const applied = applyFill(account, order, fill, {
        clientOrderId: `t-${i}`,
        at: "2026-11-30T00:00:00.000Z",
      });
      assert.equal(applied.ok, true);
      if (!applied.ok) return;
      account = applied.account;
    }
    assert.equal(account.trades.length, MAX_TRADE_HISTORY);
    assert.equal(account.trades.at(-1)?.clientOrderId, `t-${MAX_TRADE_HISTORY + 9}`);
  });
});

describe("markToMarket", () => {
  it("marks positions at the live bid", () => {
    const buy = simulateFill(
      { yesBids: [], noBids: [{ priceCents: 60, contracts: 10 }] },
      buyYes(10, 40),
    );
    const bought = applyFill(emptyAccount(), buyYes(10, 40), buy, {
      clientOrderId: "buy",
      at: "2026-11-30T00:00:00.000Z",
    });
    assert.equal(bought.ok, true);
    if (!bought.ok) return;
    const marked = markToMarket(bought.account, [{ ticker: "KXFED-TEST", yesBidCents: 30, noBidCents: 70 }]);
    assert.equal(marked.positions[0]?.marketValueCents, 300);
    assert.equal(marked.positions[0]?.unrealizedPnlCents, 300 - 417);
    assert.equal(marked.equityCents, bought.account.cashCents + 300);
    const unmarked = markToMarket(bought.account, []);
    assert.equal(unmarked.positions[0]?.marketValueCents, 0);
    assert.equal(unmarked.equityCents, bought.account.cashCents);
  });
});
