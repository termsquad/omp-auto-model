import { expect, test } from "bun:test";
import type { ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { policySchema } from "../../src/core/policy";
import { modelOrigin } from "../../src/host/catalog";
import { PolicyStore } from "../../src/runtime/policy-store";
import { A, ALIAS, B } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

test("production router changes effort and provider at the write boundary, with Prewalk and a separate shell pending", async () => {
  const { trace, model, sideResult, messages } = await sdk("handoff-routed", {
    launcher: true, productRouter: true, model: `${A}/shared`, prompt: "Design the migration architecture",
    prewalkAuto: "escalate",
    async beforePrompt(session) {
      const store = new PolicyStore(session.sessionManager.getCwd());
      store.save(store.read(), policySchema.parse({
        version: 1, routing: { switchMargin: .01, holdCalls: 0 },
        providers: Object.fromEntries([A, B].map(id => [id, {
          enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true,
          originHash: modelOrigin(`https://${id}.invalid`)!.originHash,
        }])),
        models: { [`${A}/shared`]: { enabled: true, tier: 3, speed: .1 }, [`${B}/shared`]: { enabled: true, tier: 2, speed: .95 } },
      }));
      await session.prompt("/auto on");
    },
  });
  const sends = trace.filter(entry => entry.event === "send" && entry.role === "main");
  expect(sends.slice(0, 3)).toMatchObject([
    { provider: A, effort: "high", results: [] },
    { provider: A, effort: "high", results: ["call_contract_todo"] },
    { provider: B, effort: "medium", results: ["call_contract_todo", "call_contract_7"] },
  ]);
  expect(trace.filter(entry => entry.event === "external-handoff")).toEqual([]);
  expect(trace.filter(entry => entry.event === "write-effect")).toHaveLength(1);
  const history = trace.filter(entry => entry.event === "history");
  expect(history[1]).toMatchObject({ provider: A, batch: [
    { id: "call_contract_todo", thoughtSignature: "opaque", rawBlock: "fixture-wire", customWireName: "fixture-custom" },
  ] });
  // OMP may issue a reminder about the unfinished todo. Each B request
  // must still contain exactly one copy of each completed operation.
  for (const entry of history.filter(entry => entry.provider === B)) {
    expect(entry).toMatchObject({ batch: [
      { id: "call_contract_todo", name: "todo" },
      { id: "call_contract_7", name: "write", arguments: { path: "effect.txt", content: "written once\n" } },
    ] });
    expect(JSON.stringify(entry)).not.toMatch(/thoughtSignature|rawBlock|customWireName/);
  }
  const original = messages.flatMap(m => m.role === "assistant" ? m.content.filter(b => b.type === "toolCall") : []);
  expect(original.map(call => call.thoughtSignature)).toEqual(["opaque", "opaque"]);
  expect(sideResult).toMatchObject({ cancelled: false, output: expect.stringContaining("side finished") });
  expect(model?.provider).toBe(ALIAS);
});

for (const scenario of ["quota", "partial", "revoked", "forbidden", "server-no-retry", "oauth-refreshed", "oauth-sibling-rejected", "account-cap"] as const) {
  test(`production router handles ${scenario} with the same tool result and no replay after commitment`, async () => {
    const oauth = scenario === "oauth-refreshed" || scenario === "oauth-sibling-rejected";
    let refreshes = 0;
    let rotated = false;
    const { trace, sessionId } = await sdk(oauth ? "auth-recovery" : scenario === "revoked" ? "quota" : scenario, {
      launcher: true, productRouter: true, model: `${A}/shared`, prompt: "Fix a typo",
      async beforePrompt(session) {
        const store = new PolicyStore(session.sessionManager.getCwd());
        const provider = (id: string) => ({
          enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true,
          originHash: modelOrigin(`https://${id}.invalid`)!.originHash,
        });
        store.save(store.read(), policySchema.parse({ version: 1, providers: { [A]: provider(A), [B]: provider(B) },
          models: { [`${A}/shared`]: { enabled: true, tier: 2, speed: .95 }, [`${B}/shared`]: { enabled: true, tier: 3, speed: .1 } },
        }));
        if (oauth || scenario === "account-cap" || scenario === "forbidden") {
          const registry = session.modelRegistry;
          const auth = registry.authStorage;
          const account = (name: string) => ({ type: "oauth" as const, access: `fixture-${name}`, refresh: `refresh-${name}`, expires: Date.now() + 60_000, accountId: name });
          await auth.credentials.set(A, [account("original"), account("sibling")]);
          const rows = auth.credentials.list(A);
          const original = rows[0]!.id;
          const sibling = rows[1]!.id;
          let marked = false;
          if (scenario === "account-cap" || scenario === "forbidden") {
            const native = auth.limits.markReached.bind(auth.limits);
            auth.limits.markReached = async (provider, id, options) => {
              expect(scenario).toBe("account-cap");
              expect(marked).toBe(false);
              expect([provider, id, options?.credentialId]).toEqual([A, session.sessionId, original]);
              const result = await native(provider, id, options);
              marked = result.switched;
              return result;
            };
          }
          const resolveNative = registry.resolver.bind(registry);
          const resolveFixture: ApiKeyResolver = request => {
            if (request.error === undefined) {
              if (marked) {
                rotated = true;
                return { apiKey: "fixture-sibling", credentialId: sibling };
              }
              return { apiKey: "fixture-original", credentialId: original };
            }
            expect(request.lastChance).toBe(false);
            expect(request.previousKey).toBe("fixture-original");
            expect(++refreshes).toBe(1);
            return { apiKey: "fixture-updated", credentialId: scenario === "oauth-refreshed" ? original : sibling };
          };
          const resolver: typeof registry.resolver = (target, options) => {
            if (typeof target === "string") {
              if (target === A) return resolveFixture;
              return resolveNative(target, typeof options === "object" ? options : undefined);
            }
            return target.provider === A ? resolveFixture : resolveNative(target, typeof options === "string" ? options : undefined);
          };
          registry.resolver = resolver;
        }
        await session.prompt("/auto on");
        expect(session.model?.provider).toBe(ALIAS);
      },
      async onSendA(call, session) {
        if (call !== 2 || scenario !== "revoked") return;
        const store = new PolicyStore(session.sessionManager.getCwd());
        const snapshot = store.read();
        const policy = structuredClone(snapshot.policy);
        policy.models[`${B}/shared`]!.enabled = false;
        store.save(snapshot, policy);
      },
      async afterPrompt(session) {
        expect(session.model?.provider).toBe(ALIAS);
        await session.prompt("/auto off");
        expect(session.model?.provider).toBe(A);
        await session.prompt("Continue manually");
      },
    });
    expect(trace.filter(entry => entry.event === "effect")).toEqual([{ event: "effect", id: "call_contract_7" }]);
    const sends = trace.filter(entry => entry.event === "send" && entry.role === "main");
    const recoveredSameModel = scenario === "oauth-refreshed" || scenario === "account-cap";
    expect(sends.map(entry => entry.provider)).toEqual(scenario === "quota" ? [A, A, B, A] : recoveredSameModel ? [A, A, A, A] : [A, A, A]);
    expect(refreshes).toBe(oauth ? 1 : 0);
    expect(rotated).toBe(scenario === "account-cap");
    if (recoveredSameModel) expect(sends[2]?.results).toEqual(["call_contract_7"]);
    expect(sends.map(entry => entry.id)).toEqual(sends.map(() => sessionId));
    expect(sends.filter(entry => entry.provider === B).flatMap(entry => entry.results ?? [])).toEqual(scenario === "quota" ? ["call_contract_7"] : []);
    expect(trace.filter(entry => entry.event === "turn").at(-2)?.stop).toBe(scenario === "quota" || recoveredSameModel ? "stop" : "aborted");
    expect(trace.filter(entry => entry.event === "turn").at(-1)?.selected).toBe(`${A}/shared`);
  });
}
