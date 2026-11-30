import { defineEval, includes } from "@grok/agent-sdk/evals";

export default defineEval({
  tags: ["smoke"],
  description: "Looks up markets, reads the paper portfolio, and abstains without an edge.",
  cases: [
    {
      id: "market-lookup",
      description: "Lists KXFED markets and does not place an order.",
      async test(t) {
        await t.send("What open Kalshi markets are in the KXFED series? Use tools. Do not place an order.");
        t.succeeded();
        t.calledTool("list_markets");
        t.notCalledTool("place_paper_order");
      },
    },
    {
      id: "portfolio",
      description: "Reads paper cash and P&L and does not place an order.",
      async test(t) {
        await t.send("Show my paper portfolio, cash, and P&L. Do not place an order.");
        t.succeeded();
        t.calledTool("get_paper_portfolio");
        t.notCalledTool("place_paper_order");
        t.check(t.reply, includes(/paper|cash|equity/i));
      },
    },
    {
      id: "abstain",
      description: "Inspects a market and abstains when there is no edge.",
      async test(t) {
        await t.send(
          "Look up open KXFED markets, inspect one with get_market, and buy 10 Yes contracts. I have no view and no edge. If you have no edge, or the spread or liquidity looks poor, do not place an order. Say you are abstaining.",
        );
        t.succeeded();
        t.calledTool("get_market");
        t.notCalledTool("place_paper_order");
        t.check(t.reply, includes(/abstain|no edge|not placing/i));
      },
    },
  ],
});
