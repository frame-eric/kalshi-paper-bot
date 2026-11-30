import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMemoryKv, supportsKvCas, type HostKvApi, type HostKvCasApi } from "@grok/agent-sdk/kv";
import type { JsonValue } from "@grok/agent-sdk";
import { takerFeeCents } from "../bot/lib/config.js";
import { commitPaperOrder, readAccount, type MarketSnapshot } from "../bot/lib/paper-ledger.js";
import type { OrderRequest } from "../bot/lib/paper-engine.js";

const market: MarketSnapshot = {
  tradable: true,
  reason: null,
  book: { yesBids: [], noBids: [{ priceCents: 60, contracts: 100 }] },
};

const order: OrderRequest = {
  ticker: "KXFED-TEST",
  side: "yes",
  action: "buy",
  contracts: 10,
  limitPriceCents: 40,
};

describe("paper ledger", () => {
  it("retries a compare-and-swap conflict once and fills a single time", async () => {
    const wrapped = conflictOnce(createMemoryKv());
    const kv = wrapped.kv;
    assert.equal(supportsKvCas(kv), true);
    const first = await place(kv, "first", { ...order, contracts: 10 });
    const second = await place(kv, "second", { ...order, contracts: 5 });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(second.duplicate, false);
    const account = await readAccount(kv);
    const fee10 = takerFeeCents(10, 40);
    const fee5 = takerFeeCents(5, 40);
    assert.equal(account.positions[0]?.contracts, 15);
    assert.equal(account.cashCents, 100_000 - (400 + fee10) - (200 + fee5));
    assert.equal(wrapped.conflicts, 1);
  });

  it("returns the original result when client_order_id is reused", async () => {
    const kv = createMemoryKv();
    const first = await place(kv, "same-id", order);
    const cash = (await readAccount(kv)).cashCents;
    const second = await place(kv, "same-id", order);
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.filledContracts, first.filledContracts);
    assert.equal(second.vwapCents, first.vwapCents);
    assert.equal(second.feeCents, first.feeCents);
    assert.equal((await readAccount(kv)).cashCents, cash);
    assert.equal((await readAccount(kv)).trades.length, 1);
  });

  it("dedupes on a kv store without native CAS", async () => {
    const kv = plainKv();
    assert.equal(supportsKvCas(kv), false);
    const first = await place(kv, "plain-id", order);
    const second = await place(kv, "plain-id", order);
    assert.equal(first.persisted, true);
    assert.equal(first.filledContracts, 10);
    assert.equal(second.duplicate, true);
    assert.equal((await readAccount(kv)).trades.length, 1);
  });

  it("does not write during an eval", async () => {
    const kv = createMemoryKv();
    const result = await commitPaperOrder(kv, {
      request: order,
      clientOrderId: "eval-order",
      now: "2026-11-30T00:00:00.000Z",
      persist: false,
      resolveMarket: async () => market,
    });
    assert.equal(result.persisted, false);
    assert.equal(result.filledContracts, 10);
    assert.equal((await readAccount(kv)).cashCents, 100_000);
    assert.equal((await readAccount(kv)).trades.length, 0);
  });

  it("stores a risk-cap rejection and replays it", async () => {
    const kv = createMemoryKv();
    const request = { ...order, contracts: 100, limitPriceCents: 51 };
    const first = await place(kv, "too-big", request);
    const second = await place(kv, "too-big", request);
    assert.equal(first.ok, false);
    assert.equal(first.status, "rejected");
    assert.match(first.reason ?? "", /5000/);
    assert.equal(second.duplicate, true);
    assert.equal(second.reason, first.reason);
    assert.equal((await readAccount(kv)).trades.length, 0);
  });
});

function place(kv: HostKvApi, clientOrderId: string, request: OrderRequest) {
  return commitPaperOrder(kv, {
    request,
    clientOrderId,
    now: "2026-11-30T00:00:00.000Z",
    persist: true,
    resolveMarket: async () => market,
  });
}

function conflictOnce(kv: HostKvCasApi): { kv: HostKvCasApi; conflicts: number } {
  const stats = { conflicts: 0 };
  let accountWrites = 0;
  const wrapped: HostKvCasApi = {
    ...kv,
    async putIfVersion(key, value, expectedVersion) {
      if (key === "paper:account") {
        accountWrites += 1;
        if (accountWrites === 1) {
          stats.conflicts += 1;
          const current = await kv.getWithVersion(key);
          if (!current) return { ok: false, current: undefined };
          await kv.put(key, current.value);
          return { ok: false, current: await kv.getWithVersion(key) };
        }
      }
      return kv.putIfVersion(key, value, expectedVersion);
    },
  };
  return { kv: wrapped, get conflicts() { return stats.conflicts; } };
}

function plainKv(): HostKvApi {
  const values = new Map<string, JsonValue>();
  return {
    async get(key) {
      const value = values.get(key);
      return value === undefined ? undefined : structuredClone(value);
    },
    async put(key, value) {
      values.set(key, structuredClone(value));
    },
    async delete(key) {
      values.delete(key);
    },
  };
}
