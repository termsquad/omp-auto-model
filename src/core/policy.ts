import { z } from "zod";
import type { FixedRate } from "./pricing";

export const efforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const taskKinds = ["chat", "edit", "code", "debug", "test", "vision", "architecture", "security"] as const;
export const profiles = ["auto", "quality", "fast", "economy", "subscription-first", "custom"] as const;

const safeId = /^[^\s\p{C}*?]+$/u;
const reserved = { ["__proto__"]: true, prototype: true, constructor: true } as const;
const segment = (id: string) => !Object.hasOwn(reserved, id) && safeId.test(id) && !id.includes("\\");
export const providerId = z.string().min(1).max(128).refine(id => segment(id) && !id.includes("/"));
export const modelKeySchema = z.string().min(3).max(512).refine(key => {
  const index = key.indexOf("/");
  return index > 0 && providerId.safeParse(key.slice(0, index)).success && key.slice(index + 1).split("/").every(segment);
});
const cap = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const originHash = z.string().regex(/^[a-f0-9]{64}$/);
const budgetSchema = z.strictObject({
  period: z.enum(["5h", "day", "week", "month"]),
  maxUsd: z.number().positive().max(Number.MAX_SAFE_INTEGER / 1e6).optional(),
  maxRequests: cap.optional(),
  reserveRecoveryRequests: z.number().int().nonnegative().optional(),
  reserveUsd: z.number().nonnegative().default(0),
  reserveFor: z.array(z.enum(taskKinds)).max(taskKinds.length).default([]),
}).refine(value => (value.maxUsd !== undefined || value.maxRequests !== undefined) && value.reserveUsd <= (value.maxUsd ?? 0) &&
  (value.reserveRecoveryRequests ?? 0) <= (value.maxRequests ?? 0));
export const providerPolicySchema = z.strictObject({
  enabled: z.boolean().default(false),
  originHash,
  billing: z.enum(["subscription", "local", "metered"]),
  coverage: z.enum(["included", "capped-plan", "exact"]),
  hardCapConfirmed: z.boolean().default(false),
  includeNewModels: z.boolean().default(false),
  priority: z.number().min(0.5).max(2).default(1),
  reservePct: z.number().min(0).max(99).default(0),
  reserveMode: z.enum(["soft", "strict"]).default("soft"),
  allowOverage: z.boolean().default(false),
  budget: budgetSchema.optional(),
}).refine(value => {
  if ((value.billing === "metered" || value.allowOverage) && value.budget?.maxUsd === undefined) return false;
  if (value.coverage === "capped-plan" && (value.billing !== "subscription" || !value.hardCapConfirmed)) return false;
  return !value.includeNewModels || (value.billing === "subscription" && value.coverage !== "exact" && !value.allowOverage);
});

const modelPolicySchema = z.strictObject({
  enabled: z.boolean().optional(),
  covered: z.boolean().optional(),
  rateConsent: originHash.optional(),
  tier: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
  specialties: z.array(z.enum(taskKinds)).max(taskKinds.length).optional(),
  speed: z.number().min(0).max(1).optional(),
  maxEffort: z.enum(efforts).optional(),
});
const classifierSchema = z.strictObject({
  selector: z.union([z.literal("@judge"), z.literal("local"), modelKeySchema]).default("@judge"),
  approvedModel: modelKeySchema.nullable().default(null),
  originHash: originHash.optional(),
  allowExcerpt: z.boolean().default(false),
  shadow: z.boolean().default(false),
  timeoutMs: z.number().int().min(100).max(3000).default(900),
  reclassifyCooldownMs: z.number().int().min(1000).max(3_600_000).default(60_000),
  maxCallsPerHour: z.number().int().min(0).max(3600).default(12),
}).refine(value => value.approvedModel === null || value.originHash !== undefined);
const routingSchema = z.strictObject({
  maxEffort: z.enum(efforts).default("xhigh"),
  switchMargin: z.number().min(0).max(0.5).default(0.08),
  holdCalls: z.number().int().min(0).max(5).default(2),
  maxAttempts: z.number().int().min(1).max(8).default(4),
  contextWindowCap: cap.optional(),
  outputTokenCap: cap.optional(),
});
export const policySchema = z.strictObject({
  version: z.literal(1),
  profile: z.enum(profiles).default("auto"),
  commandAlias: z.literal("auto").nullable().default("auto"),
  classifier: classifierSchema.prefault({}),
  providers: z.record(providerId, providerPolicySchema).default({}),
  models: z.record(modelKeySchema, modelPolicySchema).default({}),
  routing: routingSchema.prefault({}),
  aliasHint: z.strictObject({ contextWindow: cap, maxTokens: cap }).optional(),
  customWeights: z.array(z.number().nonnegative()).length(9).refine(items => {
    const sum = items.reduce((total, item) => total + item, 0);
    return Number.isFinite(sum) && sum > 0;
  }).optional(),
}).refine(value => value.profile !== "custom" || value.customWeights !== undefined);

export type Policy = z.infer<typeof policySchema>;
export type ProviderPolicy = z.infer<typeof providerPolicySchema>;
export type TaskKind = typeof taskKinds[number];
export type EffortChoice = typeof efforts[number];

export interface Coverage {
  originHash: string;
  pricing: "included" | "free" | "fixed" | "variable" | "unknown";
  planRate?: "capped" | "confirm-model";
  rate?: FixedRate;
  local: boolean;
}

export function poolAllows(policy: Policy, key: string, coverage: Coverage): boolean {
  const provider = policy.providers[key.slice(0, key.indexOf("/"))];
  const model = policy.models[key];
  if (!provider?.enabled || model?.enabled === false || provider.originHash !== coverage.originHash) return false;
  const selected = model?.enabled === true;
  if (provider.billing === "metered" || provider.allowOverage) {
    return selected && !!provider.budget?.maxUsd && !!coverage.rate && model.rateConsent === coverage.rate.fingerprint;
  }
  if (provider.budget?.maxUsd !== undefined && provider.billing !== "local") return false;
  // A plan's reference rate is not proof of inclusion or permission to buy credits.
  if (coverage.planRate) return selected && provider.billing === "subscription" &&
    provider.coverage === "capped-plan" && provider.hardCapConfirmed && !provider.allowOverage &&
    (coverage.planRate !== "confirm-model" || model.covered === true);
  const listedIncluded = coverage.pricing === "included" || coverage.pricing === "free";
  const extraCost = coverage.pricing === "fixed" || coverage.pricing === "variable";
  if (provider.billing === "local") return selected && coverage.local;
  if (extraCost) return false;
  if (!selected && !provider.includeNewModels) return false;
  if (provider.coverage === "included") return listedIncluded;
  if (provider.coverage === "capped-plan") return provider.hardCapConfirmed;
  return selected && model?.covered === true;
}
