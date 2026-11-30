import { prompt } from "@grok/agent-sdk";
import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { TRADING_MODE, formatDollars } from "../lib/config.js";
import { dollarsToCents, listOpenMarkets } from "../lib/kalshi.js";

export default defineTool({
  description: prompt`
    List tradable open Kalshi markets, highest volume first.
    Multivariate combo markets are excluded. Pass series_ticker
    (for example KXFED, KXBTC, KXHIGHNY, KXGDP) to avoid the
    illiquid unfiltered feed. Read-only. Paper trading only.
  `,
  execution: "server",
  effect: "read",
  inputSchema: z.object({
    series_ticker: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  async execute({ series_ticker, limit }) {
    try {
      const markets = await listOpenMarkets({
        seriesTicker: series_ticker,
        limit: limit ?? 20,
      });
      return {
        ok: true,
        tradingMode: TRADING_MODE,
        seriesTicker: series_ticker ?? null,
        markets: markets.map((market) => ({
          ticker: market.ticker,
          title: market.title,
          subtitle: market.subtitle,
          closeTime: market.closeTime,
          eventTicker: market.eventTicker,
          seriesTicker: market.seriesTicker,
          volume: Number(market.volumeFp),
          openInterest: Number(market.openInterestFp),
          yesBid: quote(market.yesBidDollars),
          yesAsk: quote(market.yesAskDollars),
          noBid: quote(market.noBidDollars),
          noAsk: quote(market.noAskDollars),
        })),
      };
    } catch (error) {
      return { ok: false, tradingMode: TRADING_MODE, error: message(error) };
    }
  },
});

function quote(dollars: string): { cents: number; dollars: string } | null {
  const cents = dollarsToCents(dollars);
  if (cents < 1 || cents > 99) return null;
  return { cents, dollars: formatDollars(cents) };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
