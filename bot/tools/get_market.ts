import { prompt } from "@grok/agent-sdk";
import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { TRADING_MODE, formatDollars } from "../lib/config.js";
import { getMarket, getOrderbook, isTradable, tradableReason } from "../lib/kalshi.js";
import { quotesFromBook, topLevels, type OrderBook } from "../lib/paper-engine.js";

export default defineTool({
  description: prompt`
    Fetch one Kalshi market: metadata, top 5 bid levels on each side,
    best Yes/No bid and ask, spread, close time, and whether it is
    tradable in this paper bot. Call this before place_paper_order.
  `,
  execution: "server",
  effect: "read",
  inputSchema: z.object({
    ticker: z.string().min(1),
  }),
  async execute({ ticker }) {
    try {
      const market = await getMarket(ticker);
      let bookError: string | null = null;
      let book: OrderBook = { yesBids: [], noBids: [] };
      try {
        book = await getOrderbook(ticker);
      } catch (error) {
        bookError = error instanceof Error ? error.message : String(error);
      }
      const quotes = quotesFromBook(book);
      const tradable = isTradable(market);
      return {
        ok: true,
        tradingMode: TRADING_MODE,
        tradable,
        tradableReason: tradableReason(market),
        bookError,
        market: {
          ticker: market.ticker,
          title: market.title,
          subtitle: market.subtitle,
          status: market.status,
          closeTime: market.closeTime,
          eventTicker: market.eventTicker,
          seriesTicker: market.seriesTicker,
          volume: Number(market.volumeFp),
          openInterest: Number(market.openInterestFp),
          priceLevelStructure: market.priceLevelStructure,
          rulesPrimary: market.rulesPrimary,
        },
        quotes: {
          yesBid: money(quotes.yesBidCents),
          yesAsk: money(quotes.yesAskCents),
          noBid: money(quotes.noBidCents),
          noAsk: money(quotes.noAskCents),
          spread: money(quotes.spreadCents),
        },
        yesBids: topLevels(book.yesBids, 5).map(level),
        noBids: topLevels(book.noBids, 5).map(level),
      };
    } catch (error) {
      return {
        ok: false,
        tradingMode: TRADING_MODE,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },
});

function level(entry: { priceCents: number; contracts: number }) {
  return {
    priceCents: entry.priceCents,
    priceDollars: formatDollars(entry.priceCents),
    contracts: entry.contracts,
  };
}

function money(cents: number | null): { cents: number; dollars: string } | null {
  if (cents == null) return null;
  return { cents, dollars: formatDollars(cents) };
}
