import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { getSupportedStandardEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import type { Tier } from "./decision";
import { efforts, type EffortChoice, type TaskKind } from "./policy";

interface Profile {
  ids: string[]; family: string; vendor: string; revision: string; tier: Tier; specialties: TaskKind[];
  evaluatedEffort: "high" | "unknown"; evidence: string;
}
// Product calibration for OMP 19.8.15, not a comparison of benchmark scores.
const profiles: Profile[] = [
  { ids: ["gpt-6.3-astra"], vendor: "openai", family: "gpt", revision: "6.3.0", tier: 4, specialties: ["code", "debug"],
    evaluatedEffort: "high", evidence: "https://openai.com/index/introducing-gpt-6-3-astra/" },
  { ids: ["gpt-6.2-sol"], vendor: "openai", family: "gpt", revision: "6.2.0", tier: 3, specialties: ["code", "test"],
    evaluatedEffort: "high", evidence: "Local comparison: 8 Node tasks, 79 checks at high effort" },
  { ids: ["gpt-5.2", "gpt-5.2-2025-12-11"], vendor: "openai", family: "gpt", revision: "5.2.0", tier: 3, specialties: ["code", "debug"],
    evaluatedEffort: "high", evidence: "https://openai.com/index/introducing-gpt-5-2/" },
  ...["opus", "sonnet"].map((family): Profile => ({ ids: [`claude-${family}-5-6`], vendor: "anthropic", family, revision: "5.6.0",
    tier: family === "opus" ? 4 : 3, specialties: ["code", "debug"], evaluatedEffort: "high",
    evidence: "https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6?section=benchmarks" })),
  { ids: ["deepseek-v4.1-flash-1214"], vendor: "deepseek", family: "flash", revision: "4.1.0", tier: 2, specialties: ["code", "edit"],
    evaluatedEffort: "unknown", evidence: "https://api-docs.deepseek.com/news/news261214/" },
];
const exact = new Map(profiles.flatMap(profile => profile.ids.map(id => [id, profile] as const)));
function match(model: Model) {
  const id = model.identity;
  if (!id || id.thinkingVariant || id.effort) return;
  const profile = exact.get(id.logicalId ?? model.id);
  if (!profile || (exact.has(model.id) && exact.get(model.id) !== profile)) return;
  if (id.class === profile.vendor && id.family === profile.family && id.revision === profile.revision) return profile;
}

export function referenceMedian(models: readonly Model[]): number | undefined {
  const samples = new Map<Profile, number>();
  for (const model of models) {
    const profile = match(model);
    if (!profile || profile.tier < 3 || !model.int || !Number.isFinite(model.int) || model.int <= 0) continue;
    const previous = samples.get(profile);
    samples.set(profile, previous === undefined || previous === model.int ? model.int : NaN);
  }
  const sorted = [...samples.values()].filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length < 3) return;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
let threshold: number | undefined;
function catalogThreshold() {
  return threshold ??= referenceMedian([
    getBundledModel("openai-codex", "gpt-6.3-astra"), getBundledModel("openai-codex", "gpt-6.2-sol"),
    getBundledModel("anthropic", "claude-opus-5-6"), getBundledModel("anthropic", "claude-sonnet-5-6"),
    getBundledModel("openai", "gpt-5.2"),
  ].filter(Boolean)) ?? Infinity;
}

export interface Assessment { tier: Tier; source: string; specialties?: readonly TaskKind[]; evidence?: string }
export function capability(model: Model, effort: EffortChoice | "native", override?: Tier, median?: number): Assessment {
  if (override) return { tier: override, source: "User override" };
  const index = effort === "native" ? 0 : efforts.indexOf(effort);
  const profile = match(model);
  if (profile) {
    const ceiling = profile.evaluatedEffort !== "high" || index >= 4 ? 4 : index >= 3 ? 3 : 2;
    return { tier: Math.min(profile.tier, ceiling) as Tier, source: "Profile v1", specialties: profile.specialties, evidence: profile.evidence };
  }
  const tools = model.supportsTools === true;
  if (!tools || model.thinking?.unverified || model.thinking?.dialectUnverified || !model.reasoning ||
    !getSupportedStandardEfforts(model).some(level => efforts.indexOf(level) >= 3)) return { tier: 1, source: "Basic estimate" };
  const qualified = index >= 4 && model.identity?.class && model.identity.class !== "unknown" && Number.isFinite(model.int) &&
    (model.int ?? 0) >= (median ?? catalogThreshold());
  return qualified ? { tier: 3, source: "Catalog estimate" } : { tier: 2, source: "Tools and reasoning" };
}
