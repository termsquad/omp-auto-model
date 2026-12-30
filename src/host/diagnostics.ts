import { routingWeights, type CallNeeds, type Route } from "../core/decision";
import type { Policy } from "../core/policy";

const factors = ["capability", "effort", "quota", "price", "speed", "cache", "context", "reliability", "specialty"];
export function explainRank(policy: Policy, need: CallNeeds, ranked: readonly Route[], rejected: ReadonlyMap<string, string>, ms: number) {
  const lines = [
    `Task: ${need.task.kind} · complexity ${need.task.complexity}${need.task.critical ? " · critical" : ""}`,
    `Estimated next action: ${need.stage} · ${need.kind} · minimum tier ${need.floor}`,
    `Weights: ${policy.profile} · ${routingWeights(policy, need.task).map((w, i) => `${factors[i]} ${w}`).join(", ")}`,
  ];
  const best = ranked[0];
  if (best) {
    lines.push(`Capability: ${best.assessment.source}${best.assessment.evidence ? ` · ${best.assessment.evidence}` : ""}`,
      `Scores: ${best.dimensions.map((n, i) => `${factors[i]} ${n.toFixed(2)}`).join(", ")}`,
      `Marginal cost estimate: $${best.expectedUsd.toFixed(6)} · ${best.outputLimit} output tokens max`);
    if (best.retained) lines.push(`Kept current route: ${best.retained === "hold" ? "minimum hold" : "switch margin"}.`);
    lines.push(`Top routes: ${ranked.slice(0, 3).map(r => `${r.key} (${r.effort}) ${r.score.toFixed(3)}`).join(" · ")}`);
  }
  if (rejected.size) lines.push(`Excluded (${rejected.size}): ${Array.from(rejected).slice(0, 5).map(([id, why]) => `${id}: ${why}`).join(" · ")}`);
  lines.push(`Routing: ${ms.toFixed(2)} ms (selection and tokenization only)`);
  return lines.join("\n");
}
