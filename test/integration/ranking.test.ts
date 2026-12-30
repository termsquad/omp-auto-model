import { expect, test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import { capability, referenceMedian } from "../../src/core/capabilities";
import { RouteHistory } from "../../src/core/history";
import { deriveCall, selectRoutes } from "../../src/core/decision";
import { policySchema } from "../../src/core/policy";
import { chatCandidate } from "../../src/host/catalog";

const astra = getBundledModel("openai-codex", "gpt-6.3-astra");
const sol = getBundledModel("openai-codex", "gpt-6.2-sol");
const opus = getBundledModel("anthropic", "claude-opus-5-6");
const sonnet = getBundledModel("anthropic", "claude-sonnet-5-6");

test("capability follows the exact identity, effort and revision, not the name or marketing", () => {
  expect(capability(astra, "high")).toMatchObject({ tier: 4, source: "Profile v1" });
  expect(capability(astra, "low").tier).toBe(2);
  expect(capability(astra, "medium").tier).toBe(3);
  expect(capability(sol, "high").tier).toBe(3);
  expect(capability(opus, "high").tier).toBe(4);
  expect(capability(sonnet, "high").tier).toBe(3);
  for (const identity of [{ class: "unknown" }, { ...astra.identity!, revision: "7.0.0" },
    { ...astra.identity!, class: "anthropic" }, { ...astra.identity!, logicalId: "gpt-5.2" }]) {
    expect(capability({ ...astra, identity }, "high").tier).toBeLessThan(4);
  }
  expect(referenceMedian([astra, astra, opus])).toBeUndefined();
  expect(referenceMedian([astra, opus, sonnet, astra])).toBe(61);
  expect(referenceMedian([astra, opus, sonnet, { ...astra, int: 99 }])).toBeUndefined();
  const future = { ...astra, id: "future", supportsTools: true };
  expect(capability(future, "high", undefined, 60).tier).toBe(3);
  for (const int of [undefined, NaN, 30]) expect(capability({ ...future, int }, "high", undefined, 60).tier).toBe(2);
  expect(capability({ ...future, supportsTools: false }, "high").tier).toBe(1);
  expect(capability({ ...future, identity: { class: "unknown" } }, "high").tier).toBe(2);
});

function competition() {
  const candidates = ["a-frontier", "z-routine"].map(id => chatCandidate({ ...astra, id, provider: "race", supportsTools: true })!);
  const [big, small] = candidates;
  const policy = policySchema.parse({ version: 1, providers: { race: {
    billing: "subscription", coverage: "included", enabled: true, originHash: small!.coverage.originHash,
  } }, models: { [big!.key]: { enabled: true, tier: 4 }, [small!.key]: { enabled: true, tier: 1 } } });
  const context: Context = { messages: [{ role: "user", timestamp: 1, content: "Fix a typo" }] };
  return { candidates, policy, context, need: deriveCall(context), history: new RouteHistory(),
    tokenizer: (m: Model) => new Tokenizer(m), quota: () => ({ mode: "unknown" as const, admitted: true, score: .15 }) };
}

test("observed time to first output, speed and recent failures affect only the measured route and effort", () => {
  const input = competition();
  const [big, small] = input.candidates;
  input.policy.profile = "custom";
  input.policy.customWeights = [0, 0, 0, 0, 1, 0, 0, 0, 0];
  const rank = () => selectRoutes({ ...input, pin: "low" });
  input.history.record(big!, "low", true, 10, 500, 1010);
  input.history.record(small!, "low", true, 3000, 2, 4000);
  expect(rank()[0]?.key).toBe(big!.key);
  expect(input.history.sample(big!, "medium").tps).toBeUndefined();
  expect(input.history.sample({ ...big!, coverage: { ...big!.coverage, originHash: "b".repeat(64) } }, "low").reliability).toBe(.8);
  input.policy.customWeights = [0, 0, 0, 0, 0, 0, 0, 1, 0];
  input.history.record(big!, "low", false);
  expect(rank()[0]?.key).toBe(small!.key);
  for (let i = 0; i < 20; i++) input.history.record(big!, "low", true);
  expect(input.history.sample(big!, "low").reliability).toBeCloseTo(24 / 25);
  expect(rank()[0]?.key).toBe(big!.key);
});

test("cheapest sufficient tie, heat and hold margin never defeat a hard filter", () => {
  const input = competition();
  const [big, small] = input.candidates;
  input.policy.models[big!.key]!.speed = .2;
  input.policy.models[small!.key]!.speed = .9;
  const previous = { key: big!.key, held: 2 };
  expect(selectRoutes({ ...input, previous })[0]).toMatchObject({ key: small!.key, effort: "low" });
  expect(selectRoutes({ ...input, previous: { ...previous, hotTokens: 2000, effort: "low" } })[0]?.key).toBe(big!.key);
  input.policy.models[small!.key]!.speed = .2;
  expect(selectRoutes(input)[0]?.key).toBe(small!.key);
  input.candidates.reverse();
  expect(selectRoutes(input)[0]?.key).toBe(small!.key);
  const rejected: string[] = [];
  const limited = { ...input, contextCap: 500, reject: (_: string, reason: string) => rejected.push(reason) };
  expect(selectRoutes(limited)).toEqual([]);
  expect(rejected).toContain("context");
  const capped = { ...limited, outputCap: 128 };
  expect(selectRoutes(capped)).toEqual([]);
  expect(rejected).toContain("unenforceable output limit");
  const explicit = { ...small!, model: { ...small!.model, omitMaxOutputTokens: false } };
  expect(selectRoutes({ ...capped, candidates: [explicit] })[0]?.outputLimit).toBe(128);
  expect(selectRoutes({ ...input, need: { ...input.need, floor: 4 }, pin: "low" })).toEqual([]);
  expect(selectRoutes({ ...input, candidates: [{ ...big!, model: { ...big!.model, supportsTools: false } }],
    need: { ...input.need, requiresTools: true } })).toEqual([]);
});
