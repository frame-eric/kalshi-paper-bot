import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bestBid, dollarsToCents, isTradable } from "../bot/lib/kalshi.js";

describe("kalshi parsing", () => {
  it("converts fixed-point dollars to cents", () => {
    assert.equal(dollarsToCents("0.5600"), 56);
    assert.equal(dollarsToCents("0.0700"), 7);
    assert.equal(dollarsToCents("1.0000"), 100);
    assert.equal(dollarsToCents("0.0150"), 2);
  });

  it("takes the highest bid and skips an empty touch", () => {
    assert.equal(bestBid([["0.0100", "5.00"], ["0.4300", "12.50"]]), 43);
    assert.equal(bestBid([["0.9300", "0.40"]]), null);
    assert.equal(bestBid([]), null);
  });

  it("excludes combo markets and non-cent books", () => {
    assert.equal(isTradable({ status: "active", priceLevelStructure: "linear_cent", mveCollectionTicker: null }), true);
    assert.equal(isTradable({ status: "active", priceLevelStructure: "linear_cent", mveCollectionTicker: "KXMVE-R" }), false);
    assert.equal(isTradable({ status: "active", priceLevelStructure: "center_deci_edge_centi_cent", mveCollectionTicker: null }), false);
    assert.equal(isTradable({ status: "closed", priceLevelStructure: "linear_cent", mveCollectionTicker: null }), false);
  });
});
