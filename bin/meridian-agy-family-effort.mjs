// Rewrite unsuffixed Antigravity family ids to the effort slug agy actually serves.
// Pi selects the effort with the thinking button; agy has no bare gemini-4-neon id.
const FAMILIES = {
  "gemini-4-neon": new Set(["low", "medium", "high", "xhigh"]),
  "gemini-4-carbon": new Set(["low", "medium", "high"]),
  "gemini-4-hydrogen": new Set(["low", "medium", "high", "xhigh"]),
  "gemini-helium": new Set(["xhigh"]),
};

function effortFromBudget(budget) {
  if (budget <= 2048) return "low";
  if (budget <= 8192) return "medium";
  return "high";
}

export default {
  name: "agy-family-effort",
  onRequest({ request }) {
    const family = request?.model;
    const efforts = FAMILIES[family];
    if (!efforts) return request;

    let effort = request.output_config?.effort;
    if (request.thinking?.type === "enabled" && Number.isFinite(request.thinking.budget_tokens)) {
      effort = effortFromBudget(request.thinking.budget_tokens);
      const display = request.thinking.display;
      request.thinking = { type: "adaptive", ...(display ? { display } : {}) };
    }
    if (!efforts.has(effort)) effort = efforts.has("xhigh") ? "xhigh" : "high";

    request.model = `${family}-${effort}`;
    if (request.output_config) {
      const { effort: _effort, ...rest } = request.output_config;
      if (Object.keys(rest).length === 0) delete request.output_config;
      else request.output_config = rest;
    }
    return request;
  },
};
