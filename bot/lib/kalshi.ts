import type { BookLevel, OrderBook } from "./paper-engine.js";

const BASE_URL = "https://api.elections.kalshi.com/trade-api/v2";
const TIMEOUT_MS = 10_000;
const MAX_MARKET_PAGES = 10;

export type KalshiMarket = {
  ticker: string;
  title: string;
  subtitle: string;
  status: string;
  closeTime: string;
  eventTicker: string;
  seriesTicker: string | null;
  yesBidDollars: string;
  yesAskDollars: string;
  noBidDollars: string;
  noAskDollars: string;
  volumeFp: string;
  openInterestFp: string;
  priceLevelStructure: string;
  mveCollectionTicker: string | null;
  rulesPrimary: string;
};

export function dollarsToCents(dollars: string): number {
  const trimmed = dollars.trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) {
    throw new Error(`invalid dollar amount: ${dollars}`);
  }
  const sign = match[1] === "-" ? -1 : 1;
  const whole = Number(match[2]);
  const frac = match[3] ?? "";
  const cents = whole * 100 + Number((frac + "00").slice(0, 2));
  const roundUp = frac.length > 2 && Number(frac[2]) >= 5;
  return sign * (cents + (roundUp ? 1 : 0));
}

export function bestBid(levels: ReadonlyArray<readonly [string, string]>): number | null {
  for (let i = levels.length - 1; i >= 0; i -= 1) {
    const level = levels[i];
    if (!level) continue;
    const qty = Number(level[1]);
    if (!Number.isFinite(qty) || qty < 1) continue;
    const cents = dollarsToCents(level[0]);
    if (cents >= 1 && cents <= 99) return cents;
  }
  return null;
}

export function isTradable(market: {
  status: string;
  priceLevelStructure: string;
  mveCollectionTicker: string | null;
}): boolean {
  return (
    market.status === "active" &&
    market.priceLevelStructure === "linear_cent" &&
    market.mveCollectionTicker == null
  );
}

export function tradableReason(market: {
  status: string;
  priceLevelStructure: string;
  mveCollectionTicker: string | null;
}): string | null {
  if (market.mveCollectionTicker != null) {
    return "multivariate combo markets are not tradable";
  }
  if (market.priceLevelStructure !== "linear_cent") {
    return `price level structure ${market.priceLevelStructure} is not linear_cent`;
  }
  if (market.status !== "active") {
    return `market status is ${market.status}`;
  }
  return null;
}

export async function listOpenMarkets(options: {
  seriesTicker?: string;
  limit?: number;
}): Promise<KalshiMarket[]> {
  const markets: KalshiMarket[] = [];
  let cursor: string | undefined;
  // Series lists span multiple pages. The unfiltered feed stays one page of combos.
  const pages = options.seriesTicker ? MAX_MARKET_PAGES : 1;
  for (let page = 0; page < pages; page += 1) {
    const params = new URLSearchParams({ status: "open", limit: "200" });
    if (options.seriesTicker) params.set("series_ticker", options.seriesTicker);
    if (cursor) params.set("cursor", cursor);
    const body = await getJson(`/markets?${params.toString()}`);
    const record = asRecord(body);
    const rows = record.markets;
    if (!Array.isArray(rows)) throw new Error("Kalshi markets response missing markets");
    for (const row of rows) {
      const market = parseMarket(row);
      const labeled = market.seriesTicker == null && options.seriesTicker
        ? { ...market, seriesTicker: options.seriesTicker }
        : market;
      if (isTradable(labeled)) markets.push(labeled);
    }
    const next = typeof record.cursor === "string" && record.cursor.length > 0 ? record.cursor : undefined;
    if (!next || next === cursor || rows.length === 0) break;
    cursor = next;
  }
  markets.sort((a, b) => Number(b.volumeFp) - Number(a.volumeFp) || a.ticker.localeCompare(b.ticker));
  return markets.slice(0, options.limit ?? markets.length);
}

export async function getMarket(ticker: string): Promise<KalshiMarket> {
  const body = await getJson(`/markets/${encodeURIComponent(ticker)}`);
  const market = asRecord(body).market;
  if (!market || typeof market !== "object") {
    throw new Error(`Kalshi market ${ticker} response missing market`);
  }
  return parseMarket(market);
}

export async function getOrderbook(ticker: string): Promise<OrderBook> {
  const body = await getJson(`/markets/${encodeURIComponent(ticker)}/orderbook`);
  const book = asRecord(body).orderbook_fp;
  const record = book && typeof book === "object" ? asRecord(book) : {};
  return {
    yesBids: parseLevels(record.yes_dollars),
    noBids: parseLevels(record.no_dollars),
  };
}

function parseLevels(value: unknown): BookLevel[] {
  if (!Array.isArray(value)) return [];
  const levels: BookLevel[] = [];
  for (const row of value) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const priceCents = dollarsToCents(String(row[0]));
    const contracts = Math.floor(Number(row[1]));
    if (priceCents < 1 || priceCents > 99 || !Number.isFinite(contracts) || contracts < 1) continue;
    levels.push({ priceCents, contracts });
  }
  return levels;
}

function parseMarket(value: unknown): KalshiMarket {
  const row = asRecord(value);
  const ticker = stringField(row, "ticker");
  if (!ticker) throw new Error("Kalshi market missing ticker");
  const mve = row.mve_collection_ticker;
  return {
    ticker,
    title: stringField(row, "title") ?? "",
    subtitle: stringField(row, "subtitle") ?? stringField(row, "yes_sub_title") ?? "",
    status: stringField(row, "status") ?? "",
    closeTime: stringField(row, "close_time") ?? "",
    eventTicker: stringField(row, "event_ticker") ?? "",
    seriesTicker: stringField(row, "series_ticker"),
    yesBidDollars: stringField(row, "yes_bid_dollars") ?? "0",
    yesAskDollars: stringField(row, "yes_ask_dollars") ?? "0",
    noBidDollars: stringField(row, "no_bid_dollars") ?? "0",
    noAskDollars: stringField(row, "no_ask_dollars") ?? "0",
    volumeFp: stringField(row, "volume_fp") ?? "0",
    openInterestFp: stringField(row, "open_interest_fp") ?? "0",
    priceLevelStructure: stringField(row, "price_level_structure") ?? "",
    mveCollectionTicker: typeof mve === "string" && mve.length > 0 ? mve : null,
    rulesPrimary: stringField(row, "rules_primary") ?? "",
  };
}

async function getJson(path: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Kalshi ${path} request failed: ${message}`);
  }
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 200);
    throw new Error(`Kalshi ${path} returned ${response.status}${detail ? `: ${detail}` : ""}`);
  }
  return response.json() as Promise<unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function stringField(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  return typeof value === "string" ? value : null;
}
