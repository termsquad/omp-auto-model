import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { policySchema, poolAllows } from "../../src/core/policy";
import { deriveAliasLimits, modelOrigin, permittedCandidates } from "../../src/host/catalog";
import { parsePolicy, PolicyConflict, PolicyStore } from "../../src/runtime/policy-store";
import { A, B } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

const origin = modelOrigin(`https://${A}.invalid`)!;
function subscribed() {
  return policySchema.parse({ version: 1, providers: {
    [A]: { enabled: true, originHash: origin.originHash, billing: "subscription", coverage: "included", includeNewModels: true },
  }, models: { [`${A}/excluded`]: { enabled: false }, [`${B}/shared`]: { enabled: true } } });
}

test("no enabled destination unless it matches provider, key, origin and permitted coverage", () => {
  const base = { ...origin, pricing: "included" as const };
  const policy = subscribed();
  expect(poolAllows(policySchema.parse({ version: 1 }), `${A}/shared`, base)).toBe(false);
  expect(poolAllows(policy, `${A}/shared`, base)).toBe(true);
  expect(poolAllows(policy, `${B}/shared`, base)).toBe(false);
  expect(poolAllows(policy, `${A}/excluded`, base)).toBe(false);
  expect(poolAllows(policy, `${A}/paid`, { ...base, pricing: "fixed" })).toBe(false);
  expect(poolAllows(policy, `${A}/uncertain`, { ...base, pricing: "unknown" })).toBe(false);
  expect(poolAllows(policy, `${A}/shared`, { ...base, originHash: modelOrigin(`https://${A}.invalid/other`)!.originHash })).toBe(false);
  policy.providers[A]!.enabled = false;
  expect(poolAllows(policy, `${A}/shared`, base)).toBe(false);
});

test.each([
  ["openai-codex", "gpt-6.2-sol"],
  ["stencil", "deepseek/deepseek-v4.1-flash"],
] as const)("%s reference prices require an explicitly selected capped model on the bundled route", (name, id) => {
  const model = getBundledModel(name, id)!;
  const key = `${model.provider}/${model.id}`;
  const native = {
    enabled: true, originHash: modelOrigin(model.baseUrl)!.originHash, billing: "subscription",
    coverage: "capped-plan", hardCapConfirmed: true, includeNewModels: true,
  };
  const make = (provider: object, selected = true) => policySchema.parse({
    version: 1, providers: { [model.provider]: provider }, models: selected ? { [key]: { enabled: true } } : {},
  });
  const eligible = make(native);
  expect(permittedCandidates([model], eligible).map(candidate => candidate.key)).toEqual([key]);
  expect(permittedCandidates([model], make(native, false))).toEqual([]);
  expect(permittedCandidates([model], make({ ...native, coverage: "included", hardCapConfirmed: false }))).toEqual([]);
  expect(permittedCandidates([model], make({ ...native, includeNewModels: false, allowOverage: true,
    budget: { period: "day", maxUsd: 1 } }))).toEqual([]);
  expect(permittedCandidates([{ ...model, baseUrl: `${model.baseUrl}?mode=custom` }], eligible)).toEqual([]);
  expect(permittedCandidates([{ ...model, requestModelId: "other-model" }], eligible)).toEqual([]);
});

test("Claude requires model confirmation in addition to the capped plan and a bundled destination", () => {
  const model = getBundledModel("anthropic", "claude-sonnet-5-6")!;
  const key = `anthropic/${model.id}`;
  const policy = policySchema.parse({ version: 1, providers: { anthropic: {
    enabled: true, originHash: modelOrigin(model.baseUrl)!.originHash, billing: "subscription",
    coverage: "capped-plan", hardCapConfirmed: true, includeNewModels: true,
  } }, models: { [key]: { enabled: true } } });
  expect(permittedCandidates([model], policy)).toEqual([]);
  policy.models[key]!.covered = true;
  expect(permittedCandidates([model], policy).map(candidate => candidate.key)).toEqual([key]);
  expect(permittedCandidates([{ ...model, baseUrl: `${model.baseUrl}?route=paid` }], policy)).toEqual([]);
  expect(permittedCandidates([{ ...model, requestModelId: "another-id" }], policy)).toEqual([]);
  policy.providers.anthropic!.coverage = "included";
  expect(permittedCandidates([model], policy)).toEqual([]);
});

test("Nexus plan admission never extends to the router, premium lanes, or pay-as-you-go", () => {
  const router = getBundledModel("fireworks-nexus", "auto")!;
  const model = { ...router, id: "nemotron-3-ultra-nvfp4", requestModelId: "accounts/fireworks/models/nemotron-3-ultra-nvfp4",
    compat: router.compat && { ...router.compat, modelRouter: false },
    cost: { input: .6, output: 2.4, cacheRead: .12, cacheWrite: 0 } };
  const native = {
    enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true,
    originHash: modelOrigin(model.baseUrl)!.originHash,
  };
  const key = `${model.provider}/${model.id}`;
  const make = (provider: object, selected = true) => policySchema.parse({
    version: 1, providers: { [model.provider]: provider },
    models: { ...(selected && { [key]: { enabled: true } }), [`${model.provider}/auto`]: { enabled: true } },
  });
  const policy = make(native);
  expect(permittedCandidates([model], policy).map(candidate => candidate.key)).toEqual([key]);
  expect(permittedCandidates([router], policy)).toEqual([]);
  expect(permittedCandidates([{ ...model, requestModelId: `accounts/fireworks/routers/${model.id}-fast` }], policy)).toEqual([]);
  expect(permittedCandidates([{ ...model, serviceTiers: ["priority"] }], policy)).toEqual([]);
  expect(permittedCandidates([{ ...model, baseUrl: `${model.baseUrl}?route=custom` }], policy)).toEqual([]);
  expect(permittedCandidates([model], make(native, false))).toEqual([]);
  expect(permittedCandidates([model], make({ ...native, coverage: "included", hardCapConfirmed: false }))).toEqual([]);
  expect(permittedCandidates([model], make({ ...native, allowOverage: true, budget: { period: "day", maxUsd: 1 } }))).toEqual([]);
});

test("policy rejects duplicates, prototype keys, caps without bounds and wildcard models", () => {
  expect(() => parsePolicy('{"version":1,"vers\\u0069on":1}')).toThrow("Duplicate or reserved key");
  expect(() => parsePolicy('{"version":1,"models":{"__proto__":{}}}')).toThrow("Duplicate or reserved key");
  expect(() => parsePolicy('{"version":1,"models":{"contract-a/*":{"enabled":true}}}')).toThrow();
  expect(() => policySchema.parse({ version: 1, providers: {
    [A]: { enabled: true, originHash: origin.originHash, billing: "metered", coverage: "exact" },
  } })).toThrow();
  expect(() => policySchema.parse({ version: 1, providers: {
    [A]: { enabled: true, originHash: origin.originHash, billing: "subscription", coverage: "capped-plan" },
  } })).toThrow();
});

test("saving a stale selection cannot overwrite another session's exclusion", () => {
  const dir = mkdtempSync(join(process.env.HOME!, "policy-"));
  try {
    const first = new PolicyStore(dir);
    const second = new PolicyStore(dir);
    first.save(first.read(), subscribed());
    const before = first.read();
    const competing = second.read();
    const excludes = structuredClone(competing.policy);
    excludes.models[`${A}/shared`] = { enabled: false };
    second.save(competing, excludes);
    expect(() => first.save(before, subscribed())).toThrow(PolicyConflict);
    expect(first.read().policy.models[`${A}/shared`]?.enabled).toBe(false);
    expect(statSync(first.directory).mode & 0o777).toBe(0o700);
    expect(statSync(first.path).mode & 0o777).toBe(0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("native launcher commands save an exact model, never grant unrelated authorization, and derive limits", async () => {
  await sdk("plain", {
    launcher: true,
    async afterPrompt(session) {
      const store = new PolicyStore(session.sessionManager.getCwd());
      await session.prompt(`/auto models enable ${B}/shared`);
      const snapshot = store.read();
      expect(snapshot.policy.models[`${B}/shared`]?.enabled).toBe(true);
      expect(snapshot.policy.models[`${A}/shared`]).toBeUndefined();
      expect(snapshot.policy.providers).toEqual({});
      expect(snapshot.policy.aliasHint).toBeUndefined();
      const policy = policySchema.parse({ ...snapshot.policy, providers: {
        [B]: { enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true, originHash: modelOrigin(`https://${B}.invalid`)!.originHash },
      } });
      store.save(snapshot, policy);
      await session.prompt(`/auto models enable ${B}/shared`);
      const updated = store.read();
      expect(updated.policy.aliasHint).toEqual({ contextWindow: 1_000_000, maxTokens: 131_072 });
      const candidates = permittedCandidates(session.modelRegistry.getAvailable(), updated.policy);
      expect(candidates.map(candidate => candidate.key)).toEqual([`${B}/shared`]);
      expect(deriveAliasLimits(candidates, updated.policy)).toEqual(updated.policy.aliasHint);
      await session.prompt(`/auto models disable-all ${B}`);
      expect(store.read().policy.models[`${B}/shared`]?.enabled).toBe(true);
      await session.prompt(`/auto models disable-all ${B} --confirm`);
      expect(store.read().policy.models[`${B}/shared`]?.enabled).toBe(false);
      expect(store.read().policy.aliasHint).toBeUndefined();
    },
  });
});
