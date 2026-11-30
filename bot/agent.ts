import { defineAgent } from "@grok/agent-sdk";

export default defineAgent({
  name: "Kalshi Paper Trader",
  description: "Paper-trades Kalshi prediction markets and never places live orders.",
  model: {
    id: "grok-4.7",
    params: [
      { id: "reasoning_effort", value: "high" },
      { id: "fast", value: "true" },
    ],
  },
  tools: [],
  hosting: {
    egressDomains: ["api.elections.kalshi.com"],
  },
});
