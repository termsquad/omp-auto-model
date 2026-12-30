import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel, getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { getModelMatchPreferences, resolveAllowedModels } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { modelKeySchema, poolAllows, type Coverage, type Policy } from "../core/policy";
import { AUTO_API_PREFIX, AUTO_PROVIDER } from "./model";
import { fixedRate } from "../core/pricing";

export const modelKey = (model: Pick<Model, "provider" | "id">) => `${model.provider}/${model.id}`;

export interface ModelOrigin { label: string; originHash: string; local: boolean }
export function modelOrigin(baseUrl: string): ModelOrigin | undefined {
  let uri: URL;
  try { uri = new URL(baseUrl); } catch { return; }
  if ((uri.protocol !== "http:" && uri.protocol !== "https:") || uri.username || uri.password) return;
  const label = `${uri.origin}${uri.pathname.replace(/\/+$/, "")}`;
  const local = uri.hostname === "localhost" || uri.hostname === "[::1]" || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(uri.hostname);
  return { label, originHash: new Bun.CryptoHasher("sha256").update(label).digest("hex"), local };
}

export interface Candidate {
  model: Model;
  key: string;
  coverage: Coverage;
}

export function chatCandidate(model: Model): Candidate | undefined {
  if (model.provider === AUTO_PROVIDER || model.api.startsWith(AUTO_API_PREFIX) ||
    model.api === "cursor-agent" || modelKind(model) !== "chat") return;
  if (model.compat && "modelRouter" in model.compat && model.compat.modelRouter) return;
  const key = modelKey(model);
  if (!modelKeySchema.safeParse(key).success) return;
  const origin = modelOrigin(model.baseUrl);
  if (!origin) return;
  const pricing = getModelPricingStatus(model);
  const coverage: Coverage = { pricing, originHash: origin.originHash, local: origin.local };
  if (pricing === "fixed" && model.provider === "openai") coverage.rate = fixedRate(model);
  const codexCredits = model.provider === "openai-codex" && model.api === "openai-codex-responses";
  const claude = model.provider === "anthropic" && model.api === "anthropic-messages" &&
    model.baseUrl === "https://api.anthropic.com" && model.id.startsWith("claude-");
  const stencilListPrice = model.provider === "stencil" && model.pricingStatus === "included";
  const nexusStandard = model.provider === "fireworks-nexus" && model.api === "openai-completions" &&
    model.baseUrl === "https://api.fireworks.ai/inference/v1" && /^[a-z0-9][a-z0-9._-]*$/.test(model.id) &&
    model.id !== "auto" && model.requestModelId === `accounts/fireworks/models/${model.id}` && !model.serviceTiers?.length;
  if (pricing === "fixed" && nexusStandard) {
    // Nexus can also bill by usage. The catalog alone does not grant coverage:
    // this route still requires an explicitly enabled model, capped plan, and OAuth.
    coverage.planRate = "capped";
  } else if (pricing === "fixed" && (codexCredits || stencilListPrice || claude)) {
    // Reference prices alone never establish subscription coverage.
    // The bundled identity check excludes custom endpoints, wire IDs, and APIs.
    const bundled = getBundledModel(model.provider, model.id);
    if (bundled?.api === model.api &&
        (model.baseUrl === bundled.baseUrl || model.baseUrl === `${bundled.baseUrl}/`) &&
        (model.requestModelId ?? model.id) === (bundled.requestModelId ?? bundled.id)) {
      coverage.planRate = claude ? "confirm-model" : "capped";
    }
  }
  return { model, key, coverage };
}

export async function allowedModels(registry: ModelRegistry, settings: Settings): Promise<Model[]> {
  return await resolveAllowedModels(registry, settings, getModelMatchPreferences(settings));
}

export function permittedCandidates(models: readonly Model[], policy: Policy): Candidate[] {
  const candidates: Candidate[] = [];
  for (const model of models) {
    const candidate = chatCandidate(model);
    if (candidate && poolAllows(policy, candidate.key, candidate.coverage)) candidates.push(candidate);
  }
  return candidates;
}

export function deriveAliasLimits(candidates: readonly Candidate[], policy: Policy): NonNullable<Policy["aliasHint"]> | undefined {
  let contextWindow = 0;
  let maxTokens = 0;
  for (const { model } of candidates) {
    const window = model.contextWindow ?? 0;
    const output = model.maxTokens ?? 0;
    if (!Number.isSafeInteger(window) || window <= 0 || !Number.isSafeInteger(output) || output <= 0) continue;
    contextWindow = Math.max(contextWindow, window);
    maxTokens = Math.max(maxTokens, output);
  }
  if (contextWindow === 0 || maxTokens === 0) return;
  contextWindow = Math.min(contextWindow, policy.routing.contextWindowCap ?? contextWindow);
  return { contextWindow, maxTokens: Math.min(maxTokens, contextWindow, policy.routing.outputTokenCap ?? maxTokens) };
}
