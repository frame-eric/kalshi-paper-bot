import {
  supportsKvCas,
  type HostKvApi,
  type HostKvCasApi,
  type KvCasResult,
  type KvVersionedEntry,
} from "@grok/agent-sdk/kv";
import type { JsonValue } from "@grok/agent-sdk";
import {
  applyFill,
  emptyAccount,
  simulateFill,
  orderLimits,
  validateOrder,
  type Account,
  type Action,
  type OrderBook,
  type OrderRequest,
  type Position,
  type Side,
  type TradeRecord,
} from "./paper-engine.js";

const ACCOUNT_KEY = "paper:account";
const ORDER_PREFIX = "paper:order:";
const MAX_CAS_ATTEMPTS = 5;

export type PlaceOrderResult = {
  ok: boolean;
  tradingMode: "paper";
  duplicate: boolean;
  persisted: boolean;
  clientOrderId: string;
  ticker: string;
  side: Side;
  action: Action;
  limitPriceCents: number;
  requestedContracts: number;
  filledContracts: number;
  vwapCents: number | null;
  feeCents: number;
  cashCents: number | null;
  reason: string | null;
  status: "filled" | "partial" | "cancelled" | "rejected";
};

export type MarketSnapshot = {
  tradable: boolean;
  reason: string | null;
  book: OrderBook;
};

type StoredOrder = {
  status: "pending" | "done";
  result: PlaceOrderResult | null;
};

export async function readAccount(kv: HostKvApi): Promise<Account> {
  const entry = await resolveCas(kv).getWithVersion(ACCOUNT_KEY);
  if (!entry) return emptyAccount();
  return accountFromJson(entry.value);
}

export async function commitPaperOrder(
  kv: HostKvApi,
  input: {
    request: OrderRequest;
    clientOrderId: string;
    now: string;
    persist: boolean;
    resolveMarket: () => Promise<MarketSnapshot>;
  },
): Promise<PlaceOrderResult> {
  const cas = resolveCas(kv);
  if (!input.persist) {
    const account = await readAccount(cas);
    const decision = await decide(account, input);
    return { ...decision.result, duplicate: false, persisted: false };
  }

  const orderKey = ORDER_PREFIX + input.clientOrderId;
  const existing = await cas.getWithVersion(orderKey);
  const stored = existing ? storedOrder(existing.value) : undefined;
  if (stored?.status === "done" && stored.result) {
    return { ...stored.result, duplicate: true, persisted: true };
  }
  if (stored?.status === "pending") {
    return rejected(input, "order already in progress", true, true);
  }

  const claimed = await cas.putIfAbsent(orderKey, { status: "pending", result: null });
  if (!claimed.ok) {
    const current = claimed.current ? storedOrder(claimed.current.value) : undefined;
    if (current?.status === "done" && current.result) {
      return { ...current.result, duplicate: true, persisted: true };
    }
    return rejected(input, "order already in progress", true, true);
  }

  let result: PlaceOrderResult;
  try {
    result = await commitClaimed(cas, input);
  } catch (error) {
    result = rejected(input, error instanceof Error ? error.message : String(error), false, true);
  }
  result = { ...result, persisted: true, duplicate: false };
  const finished = await cas.putIfVersion(
    orderKey,
    { status: "done", result },
    claimed.version,
  );
  if (!finished.ok && finished.current) {
    const winner = storedOrder(finished.current.value);
    if (winner?.status === "done" && winner.result) {
      return { ...winner.result, duplicate: true, persisted: true };
    }
  }
  return result;
}

async function commitClaimed(
  cas: HostKvCasApi,
  input: {
    request: OrderRequest;
    clientOrderId: string;
    now: string;
    resolveMarket: () => Promise<MarketSnapshot>;
  },
): Promise<PlaceOrderResult> {
  const limits = orderLimits(input.request);
  if (!limits.ok) return rejected(input, limits.reason, false, true);

  const market = await input.resolveMarket();
  let entry = await cas.getWithVersion(ACCOUNT_KEY);
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    if (!entry) entry = await cas.getWithVersion(ACCOUNT_KEY);
    const account = entry ? accountFromJson(entry.value) : emptyAccount();
    const prior = account.trades.find((trade) => trade.clientOrderId === input.clientOrderId);
    if (prior) return resultFromTrade(input, prior, account.cashCents);

    const decision = decideWithMarket(account, input, market);
    if (!decision.next) return decision.result;
    const wrote: KvCasResult = entry
      ? await cas.putIfVersion(ACCOUNT_KEY, accountToJson(decision.next), entry.version)
      : await cas.putIfAbsent(ACCOUNT_KEY, accountToJson(decision.next));
    if (wrote.ok) return decision.result;
    entry = wrote.current;
  }
  return rejected(input, "account update conflicted too many times", false, true);
}

async function decide(
  account: Account,
  input: {
    request: OrderRequest;
    clientOrderId: string;
    now: string;
    resolveMarket: () => Promise<MarketSnapshot>;
  },
): Promise<{ result: PlaceOrderResult; next: Account | null }> {
  const staticCheck = validateOrder(account, input.request);
  if (!staticCheck.ok) {
    return { result: rejected(input, staticCheck.reason, false, false), next: null };
  }
  const market = await input.resolveMarket();
  return decideWithMarket(account, input, market);
}

function decideWithMarket(
  account: Account,
  input: { request: OrderRequest; clientOrderId: string; now: string },
  market: MarketSnapshot,
): { result: PlaceOrderResult; next: Account | null } {
  const check = validateOrder(account, input.request);
  if (!check.ok) return { result: rejected(input, check.reason, false, false), next: null };
  if (!market.tradable) {
    return { result: rejected(input, market.reason ?? "market is not tradable", false, false), next: null };
  }
  const fill = simulateFill(market.book, input.request);
  if (fill.contracts < 1) {
    return {
      result: {
        ...baseResult(input),
        ok: true,
        duplicate: false,
        persisted: false,
        filledContracts: 0,
        vwapCents: null,
        feeCents: 0,
        cashCents: account.cashCents,
        reason: "immediate-or-cancel did not cross the book",
        status: "cancelled",
      },
      next: null,
    };
  }
  const applied = applyFill(account, input.request, fill, {
    clientOrderId: input.clientOrderId,
    at: input.now,
  });
  if (!applied.ok) return { result: rejected(input, applied.reason, false, false), next: null };
  const status = fill.contracts === input.request.contracts ? "filled" : "partial";
  return {
    result: {
      ...baseResult(input),
      ok: true,
      duplicate: false,
      persisted: false,
      filledContracts: fill.contracts,
      vwapCents: fill.vwapCents,
      feeCents: fill.feeCents,
      cashCents: applied.account.cashCents,
      reason: null,
      status,
    },
    next: applied.account,
  };
}

function rejected(
  input: { request: OrderRequest; clientOrderId: string },
  reason: string,
  duplicate: boolean,
  persisted: boolean,
): PlaceOrderResult {
  return {
    ...baseResult(input),
    ok: false,
    duplicate,
    persisted,
    filledContracts: 0,
    vwapCents: null,
    feeCents: 0,
    cashCents: null,
    reason,
    status: "rejected",
  };
}

function baseResult(input: { request: OrderRequest; clientOrderId: string }): Omit<
  PlaceOrderResult,
  "ok" | "duplicate" | "persisted" | "filledContracts" | "vwapCents" | "feeCents" | "cashCents" | "reason" | "status"
> {
  return {
    tradingMode: "paper",
    clientOrderId: input.clientOrderId,
    ticker: input.request.ticker,
    side: input.request.side,
    action: input.request.action,
    limitPriceCents: input.request.limitPriceCents,
    requestedContracts: input.request.contracts,
  };
}

function resultFromTrade(input: { request: OrderRequest; clientOrderId: string }, trade: TradeRecord, cashCents: number): PlaceOrderResult {
  return {
    ...baseResult(input),
    ok: true,
    duplicate: true,
    persisted: true,
    filledContracts: trade.contracts,
    vwapCents: trade.vwapCents,
    feeCents: trade.feeCents,
    cashCents,
    reason: null,
    status: trade.contracts === input.request.contracts ? "filled" : "partial",
  };
}

function accountToJson(account: Account): JsonValue {
  return {
    cashCents: account.cashCents,
    realizedPnlCents: account.realizedPnlCents,
    positions: account.positions.map((position) => ({
      ticker: position.ticker,
      side: position.side,
      contracts: position.contracts,
      costBasisCents: position.costBasisCents,
    })),
    trades: account.trades.map((trade) => ({
      clientOrderId: trade.clientOrderId,
      ticker: trade.ticker,
      side: trade.side,
      action: trade.action,
      contracts: trade.contracts,
      vwapCents: trade.vwapCents,
      feeCents: trade.feeCents,
      cashDeltaCents: trade.cashDeltaCents,
      realizedPnlCents: trade.realizedPnlCents,
      at: trade.at,
    })),
  };
}

function accountFromJson(value: JsonValue): Account {
  const row = asRecord(value);
  if (!row) return emptyAccount();
  const positions = Array.isArray(row.positions) ? row.positions.flatMap(parsePosition) : [];
  const trades = Array.isArray(row.trades) ? row.trades.flatMap(parseTrade) : [];
  return {
    cashCents: numberField(row, "cashCents") ?? emptyAccount().cashCents,
    realizedPnlCents: numberField(row, "realizedPnlCents") ?? 0,
    positions,
    trades,
  };
}

function parsePosition(value: unknown): Position[] {
  const row = asRecord(value);
  if (!row) return [];
  const side = sideField(row.side);
  const ticker = typeof row.ticker === "string" ? row.ticker : null;
  const contracts = numberField(row, "contracts");
  const costBasisCents = numberField(row, "costBasisCents");
  if (!side || !ticker || contracts == null || costBasisCents == null) return [];
  return [{ ticker, side, contracts, costBasisCents }];
}

function parseTrade(value: unknown): TradeRecord[] {
  const row = asRecord(value);
  if (!row) return [];
  const side = sideField(row.side);
  const action = row.action === "buy" || row.action === "sell" ? row.action : null;
  const ticker = typeof row.ticker === "string" ? row.ticker : null;
  const clientOrderId = typeof row.clientOrderId === "string" ? row.clientOrderId : null;
  const contracts = numberField(row, "contracts");
  const vwapCents = numberField(row, "vwapCents");
  const feeCents = numberField(row, "feeCents");
  const cashDeltaCents = numberField(row, "cashDeltaCents");
  const realizedPnlCents = numberField(row, "realizedPnlCents");
  const at = typeof row.at === "string" ? row.at : null;
  if (!side || !action || !ticker || !clientOrderId || contracts == null || vwapCents == null || feeCents == null || cashDeltaCents == null || realizedPnlCents == null || !at) {
    return [];
  }
  return [{ clientOrderId, ticker, side, action, contracts, vwapCents, feeCents, cashDeltaCents, realizedPnlCents, at }];
}

function storedOrder(value: JsonValue): StoredOrder | undefined {
  const row = asRecord(value);
  if (!row) return undefined;
  if (row.status !== "pending" && row.status !== "done") return undefined;
  const result = row.result == null ? null : parseResult(row.result);
  return { status: row.status, result };
}

function parseResult(value: unknown): PlaceOrderResult | null {
  const row = asRecord(value);
  if (!row) return null;
  const side = sideField(row.side);
  const action = row.action === "buy" || row.action === "sell" ? row.action : null;
  const status = row.status;
  if (!side || !action || (status !== "filled" && status !== "partial" && status !== "cancelled" && status !== "rejected")) {
    return null;
  }
  if (typeof row.clientOrderId !== "string" || typeof row.ticker !== "string") return null;
  return {
    ok: row.ok === true,
    tradingMode: "paper",
    duplicate: row.duplicate === true,
    persisted: row.persisted === true,
    clientOrderId: row.clientOrderId,
    ticker: row.ticker,
    side,
    action,
    limitPriceCents: numberField(row, "limitPriceCents") ?? 0,
    requestedContracts: numberField(row, "requestedContracts") ?? 0,
    filledContracts: numberField(row, "filledContracts") ?? 0,
    vwapCents: numberField(row, "vwapCents"),
    feeCents: numberField(row, "feeCents") ?? 0,
    cashCents: numberField(row, "cashCents"),
    reason: typeof row.reason === "string" ? row.reason : null,
    status,
  };
}

function sideField(value: unknown): Side | null {
  return value === "yes" || value === "no" ? value : null;
}

function numberField(row: Record<string, JsonValue>, key: string): number | null {
  const value = row[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asRecord(value: unknown): Record<string, JsonValue> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, JsonValue>;
}

type CasPort = {
  getWithVersion(key: string): Promise<KvVersionedEntry | undefined>;
  putIfAbsent(key: string, value: JsonValue): Promise<KvCasResult>;
  putIfVersion(key: string, value: JsonValue, expectedVersion: string): Promise<KvCasResult>;
};

function resolveCas(kv: HostKvApi): HostKvCasApi {
  if (supportsKvCas(kv)) return kv;
  const port = readHostCasPort(kv);
  if (port) return adaptPort(kv, port);
  return fallbackCas(kv);
}

// v2 stores CAS beside host.kv. supportsKvCas only sees methods on the object.
const HOST_KV_CAS_PORTS = Symbol.for("cursor.bdk.hostKvCasPorts");

function readHostCasPort(kv: HostKvApi): CasPort | undefined {
  const table = (globalThis as Record<symbol, unknown>)[HOST_KV_CAS_PORTS];
  if (!(table instanceof WeakMap)) return undefined;
  const port: unknown = table.get(kv);
  if (!port || typeof port !== "object") return undefined;
  const candidate = port as Partial<CasPort>;
  if (typeof candidate.getWithVersion !== "function" || typeof candidate.putIfAbsent !== "function" || typeof candidate.putIfVersion !== "function") {
    return undefined;
  }
  return candidate as CasPort;
}

function adaptPort(kv: HostKvApi, port: CasPort): HostKvCasApi {
  return {
    get: (key) => kv.get(key),
    put: (key, value) => kv.put(key, value),
    delete: (key) => kv.delete(key),
    getWithVersion: (key) => port.getWithVersion(key),
    putIfAbsent: (key, value) => port.putIfAbsent(key, value),
    putIfVersion: (key, value, expectedVersion) => port.putIfVersion(key, value, expectedVersion),
    listKeys: async () => [],
  };
}

const lockTails = new WeakMap<HostKvApi, Map<string, Promise<void>>>();

function fallbackCas(kv: HostKvApi): HostKvCasApi {
  const locked = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    let tails = lockTails.get(kv);
    if (!tails) {
      tails = new Map();
      lockTails.set(kv, tails);
    }
    const prev = tails.get(key) ?? Promise.resolve();
    const run = prev.then(task, task);
    tails.set(key, run.then(() => undefined, () => undefined));
    return run;
  };
  const read = async (key: string): Promise<KvVersionedEntry | undefined> => {
    const raw = await kv.get(key);
    if (raw === undefined) return undefined;
    const envelope = asRecord(raw);
    if (envelope && typeof envelope.version === "string" && "body" in envelope) {
      return { value: envelope.body ?? null, version: envelope.version };
    }
    return { value: raw, version: "0" };
  };
  return {
    get: async (key) => (await read(key))?.value,
    put: (key, value) => locked(key, async () => {
      const current = await read(key);
      const version = current ? nextVersion(current.version) : "1";
      await kv.put(key, { version, body: value });
    }),
    delete: (key) => kv.delete(key),
    getWithVersion: (key) => locked(key, () => read(key)),
    putIfAbsent: (key, value) => locked(key, async () => {
      const current = await read(key);
      if (current) return { ok: false, current };
      await kv.put(key, { version: "1", body: value });
      return { ok: true, version: "1" };
    }),
    putIfVersion: (key, value, expectedVersion) => locked(key, async () => {
      const current = await read(key);
      if (!current || current.version !== expectedVersion) return { ok: false, current };
      const version = nextVersion(expectedVersion);
      await kv.put(key, { version, body: value });
      return { ok: true, version };
    }),
    listKeys: async () => [],
  };
}

function nextVersion(current: string): string {
  const parsed = Number(current);
  return Number.isSafeInteger(parsed) ? String(parsed + 1) : "1";
}
