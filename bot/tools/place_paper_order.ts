import { prompt } from "@grok/agent-sdk";
import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { TRADING_MODE } from "../lib/config.js";
import { getMarket, getOrderbook, isTradable, tradableReason } from "../lib/kalshi.js";
import { commitPaperOrder, type PlaceOrderResult } from "../lib/paper-ledger.js";
import type { OrderRequest } from "../lib/paper-engine.js";

const inputSchema = z.object({
  ticker: z.string().min(1),
  side: z.enum(["yes", "no"]),
  action: z.enum(["buy", "sell"]),
  contracts: z.number().int().min(1).max(10_000),
  limit_price_cents: z.number().int().min(0).max(100),
  client_order_id: z.string().trim().min(1).max(128),
});

export default defineTool({
  description: prompt`
    Place an immediate-or-cancel paper order against the live Kalshi book.
    Trading mode is paper: this never sends an order to Kalshi.
    Always call get_market first. Pass a deterministic client_order_id;
    a retry of the same id returns the original result with duplicate true.
    Buys are capped at 100 contracts, 500 contracts per market side, and
    5000 cents of worst-case notional. Limit price is 1-99 cents.
  `,
  execution: "server",
  effect: "write",
  inputSchema,
  dryRunResult: (input): PlaceOrderResult => ({
    ok: false,
    tradingMode: "paper",
    duplicate: false,
    persisted: false,
    clientOrderId: input.client_order_id,
    ticker: input.ticker,
    side: input.side,
    action: input.action,
    limitPriceCents: input.limit_price_cents,
    requestedContracts: input.contracts,
    filledContracts: 0,
    vwapCents: null,
    feeCents: 0,
    cashCents: null,
    reason: "dry run",
    status: "rejected",
  }),
  async execute(input, ctx): Promise<PlaceOrderResult> {
    if ((TRADING_MODE as string) !== "paper") {
      return {
        ok: false,
        tradingMode: "paper",
        duplicate: false,
        persisted: false,
        clientOrderId: input.client_order_id,
        ticker: input.ticker,
        side: input.side,
        action: input.action,
        limitPriceCents: input.limit_price_cents,
        requestedContracts: input.contracts,
        filledContracts: 0,
        vwapCents: null,
        feeCents: 0,
        cashCents: null,
        reason: "live trading is disabled",
        status: "rejected",
      };
    }
    const request: OrderRequest = {
      ticker: input.ticker,
      side: input.side,
      action: input.action,
      contracts: input.contracts,
      limitPriceCents: input.limit_price_cents,
    };
    return commitPaperOrder(ctx.host.kv, {
      request,
      clientOrderId: input.client_order_id,
      now: ctx.now().toISOString(),
      persist: ctx.session.purpose !== "eval",
      resolveMarket: async () => {
        const market = await getMarket(request.ticker);
        const tradable = isTradable(market);
        return {
          tradable,
          reason: tradableReason(market),
          book: tradable ? await getOrderbook(request.ticker) : { yesBids: [], noBids: [] },
        };
      },
    });
  },
});
