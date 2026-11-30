import { prompt } from "@grok/agent-sdk";
import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { TRADING_MODE, formatDollars } from "../lib/config.js";
import { getOrderbook } from "../lib/kalshi.js";
import { readAccount } from "../lib/paper-ledger.js";
import { markToMarket, quotesFromBook, type Mark } from "../lib/paper-engine.js";

export default defineTool({
  description: prompt`
    Show the paper account: cash, open positions marked to live bids,
    realized and unrealized P&L, total equity, and recent paper trades.
    This is not a live Kalshi balance.
  `,
  execution: "server",
  effect: "read",
  inputSchema: z.object({}),
  async execute(_input, ctx) {
    const account = await readAccount(ctx.host.kv);
    const tickers = [...new Set(account.positions.map((position) => position.ticker))];
    const marks: Mark[] = await Promise.all(tickers.map(async (ticker) => {
      try {
        const quotes = quotesFromBook(await getOrderbook(ticker));
        return { ticker, yesBidCents: quotes.yesBidCents, noBidCents: quotes.noBidCents };
      } catch {
        return { ticker, yesBidCents: null, noBidCents: null };
      }
    }));
    const marked = markToMarket(account, marks);
    const recent = account.trades.slice(-10).reverse();
    return {
      ok: true,
      tradingMode: TRADING_MODE,
      paperOnly: true,
      cashCents: marked.cashCents,
      cashDollars: formatDollars(marked.cashCents),
      realizedPnlCents: marked.realizedPnlCents,
      realizedPnlDollars: formatDollars(marked.realizedPnlCents),
      unrealizedPnlCents: marked.unrealizedPnlCents,
      unrealizedPnlDollars: formatDollars(marked.unrealizedPnlCents),
      equityCents: marked.equityCents,
      equityDollars: formatDollars(marked.equityCents),
      positions: marked.positions.map((position) => ({
        ticker: position.ticker,
        side: position.side,
        contracts: position.contracts,
        costBasisCents: position.costBasisCents,
        costBasisDollars: formatDollars(position.costBasisCents),
        bidCents: position.bidCents,
        bidDollars: position.bidCents == null ? null : formatDollars(position.bidCents),
        marketValueCents: position.marketValueCents,
        marketValueDollars: formatDollars(position.marketValueCents),
        unrealizedPnlCents: position.unrealizedPnlCents,
        unrealizedPnlDollars: formatDollars(position.unrealizedPnlCents),
      })),
      recentTrades: recent.map((trade) => ({
        ...trade,
        vwapDollars: formatDollars(trade.vwapCents),
        feeDollars: formatDollars(trade.feeCents),
        cashDeltaDollars: formatDollars(trade.cashDeltaCents),
        realizedPnlDollars: formatDollars(trade.realizedPnlCents),
      })),
    };
  },
});
