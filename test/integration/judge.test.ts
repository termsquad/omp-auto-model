import { expect, test } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai";
import { cfgNoJudge } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { deriveCall } from "../../src/core/decision";
import { policySchema } from "../../src/core/policy";
import { modelOrigin } from "../../src/host/catalog";
import { NativeAdvisor } from "../../src/host/judge";
import { UsageLedger } from "../../src/runtime/ledger";
import { PolicyStore } from "../../src/runtime/policy-store";
import { A, ALIAS, B } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

test("an explicitly approved Stencil judge gets only allowlisted context, respects cooldown and never retries a 429", async () => {
  await sdk("plain", {
    async afterPrompt(session) {
      const provider = "contract-judge";
      const key = `${provider}/jev-local`;
      const url = "https://judgments.invalid";
      const hash = modelOrigin(url)!.originHash;
      session.modelRegistry.registerProvider(provider, {
        api: "stencil-systemone", baseUrl: url, apiKey: "fixture-only",
        models: [{ id: "jev-local", name: "Jev fixture", kind: "judge", reasoning: false,
          input: ["text"], contextWindow: 8192, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      }, "judge-contract");
      cfgNoJudge.override(session.settings, false);
      session.settings.setModelRole("judge", key);
      const snapshot = { revision: "test", policy: policySchema.parse({ version: 1,
        classifier: { selector: "@judge", approvedModel: key, originHash: hash, allowExcerpt: true, maxCallsPerHour: 3 },
        providers: { [provider]: { enabled: true, originHash: hash, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true } },
      }) };
      const ledger = new UsageLedger(session.sessionManager.getCwd());
      let now = Date.UTC(2026, 0, 5);
      const requests: string[] = [];
      let status = 200;
      const answer = (choice: string) => ({ type: "choice", choice, confidence: .95, probabilities: { [choice]: 1 } });
      const createAdvisor = () => new NativeAdvisor(async (target, options) => {
        expect(String(target)).toBe(`${url}/v1/systemone`);
        expect(options?.redirect).toBe("error");
        requests.push(String(options?.body));
        if (status !== 200) return new Response("limited", { status });
        return Response.json({ answers: { difficulty: answer("complex"), kind: answer("debug"), reasoning: answer("high") } });
      }, () => now);
      const advisor = createAdvisor();
      const text = "Fix private-path-91, api_key_super_secret and review output";
      const context: Context = { messages: [{ role: "user", timestamp: 1, content: [{ type: "text", text }], richText: [text] }] };
      const need = deriveCall(context);
      const input = { session, context, need, snapshot, ledger: () => ledger, stillAllowed: () => true };
      try {
        expect(await advisor.advise(input)).toMatchObject({ floor: 3, kind: "debug", source: "judge" });
        expect(await advisor.advise(input)).toMatchObject({ floor: 3, source: "cached" });
        expect(requests).toHaveLength(1);
        expect(requests[0]).toContain('"excerpt":"fix review"');
        const firstBody = JSON.parse(requests[0]!);
        expect(JSON.stringify(firstBody.questions).length).toBeLessThan(1100);
        const obvious: Context = { messages: [{ role: "user", timestamp: 3, content: "Fix a typo" }] };
        expect(await advisor.advise({ ...input, context: obvious, need: deriveCall(obvious) })).toBeUndefined();
        expect(requests).toHaveLength(1);
        expect(requests[0]).not.toContain("private-path-91");
        expect(requests[0]).not.toContain("api_key_super_secret");
        const followUp: Context = { messages: [...context.messages,
          { role: "user", content: "Do the same for other endpoints.", timestamp: 2 },
        ] };
        const repeat = { ...input, context: followUp, need: deriveCall(followUp, need.task) };
        expect(await advisor.advise(repeat)).toMatchObject({ source: "cached", floor: 3, kind: "debug" });
        expect(await createAdvisor().advise(repeat)).toBeUndefined();
        expect(await advisor.advise({ ...input, need: { ...need, stage: "environment", failure: "environment" } })).toBeUndefined();
        expect(requests).toHaveLength(1);
        now += 20_000;
        const recovery = { ...input, need: { ...need, stage: "recover" as const, floor: 4 as const } };
        expect(await advisor.advise(recovery)).toBeUndefined();
        expect(requests).toHaveLength(1);
        now += 40_000;
        status = 429;
        expect(await advisor.advise(recovery)).toBeUndefined();
        expect(requests).toHaveLength(2);
        expect(JSON.parse(requests[1]!).state).not.toHaveProperty("excerpt");
        now += 14 * 60_000;
        status = 200;
        const verify = { ...input, need: { ...need, stage: "verify" as const, floor: 2 as const } };
        expect(await advisor.advise(verify)).toMatchObject({ floor: 3 });
        expect(requests).toHaveLength(3);
        now += 5 * 60_000;
        const risk = { ...input, need: { ...need, floor: 4 as const, task: { ...need.task, critical: true } } };
        expect(await advisor.advise(risk)).toBeUndefined();
        expect(requests).toHaveLength(3);
        for (let index = 0; index < 100; index++) {
          now += 27_000;
          expect(await advisor.advise(risk)).toBeUndefined();
        }
        expect(requests).toHaveLength(3);
        expect(await advisor.advise(verify)).toMatchObject({ floor: 3 });
        expect(requests).toHaveLength(4);
        now += 25 * 60_000;
        expect(await advisor.advise(verify)).toBeUndefined();
        const changed = { ...input, snapshot: { ...snapshot, policy: { ...snapshot.policy, classifier: { ...snapshot.policy.classifier, approvedModel: "other/jev" } } } };
        expect(await advisor.advise(changed)).toBeUndefined();
        expect(requests).toHaveLength(4);
        expect(requests.slice(1).map(body => JSON.parse(body).state.excerpt)).toEqual([undefined, undefined, undefined]);
        now += 3_600_000;
        for (const richText of [["Fix"], ["Fix", { type: "secret", id: "private" }], [{ type: "paste", n: 1, content: text }]] as const) {
          const prompt: Context = { messages: [{ role: "user", content: text, timestamp: ++now, richText }] };
          const before = requests.length;
          await advisor.advise({ ...input, context: prompt, need: deriveCall(prompt) });
          expect(requests).toHaveLength(before + 1);
          expect(JSON.parse(requests[before]!).state).not.toHaveProperty("excerpt");
        }
        now += 3_600_000;
        for (const [content, excerpt] of [
          ["Refactoriza stock y conserva la interfaz", "refactor preserve interface"],
          ["Implementa el contrato de la API con validación", "implement contract api validation"],
          ["Replace endpoint /customer/private/42 with {error:message}", undefined],
        ] as const) {
          const prompt: Context = { messages: [{ role: "user", content, timestamp: ++now, richText: [content] }] };
          const before = requests.length;
          await advisor.advise({ ...input, context: prompt, need: deriveCall(prompt) });
          expect(requests).toHaveLength(before + 1);
          expect(JSON.parse(requests[before]!).state.excerpt).toBe(excerpt);
        }
        now += 3_600_000;
        for (const [content, risk] of [
          ["Implement a deep copy of private_list_928", "shared references"],
          ["Verifica el aislamiento de estado entre usuarios de private_list_928", "state isolation"],
          ["Implement a webhook that must not send twice after retries to private_list_928", "duplicate effects"],
        ] as const) {
          const prompt: Context = { messages: [{ role: "user", content, timestamp: ++now, richText: [content] }] };
          const query = { ...input, context: prompt, need: deriveCall(prompt) };
          expect(await advisor.advise(query)).toMatchObject({ source: "judge", riskAssessed: true, floor: 3 });
          expect(await advisor.advise(query)).toMatchObject({ source: "cached", riskAssessed: true, floor: 3 });
          const body = requests.at(-1)!;
          expect(body).not.toContain("private_list_928");
          expect(JSON.parse(body).state.excerpt).toContain(risk);
        }
        now += 3_600_000;
        for (const [content, allowExcerpt] of [
          ["Implement a deep copy in /private/path", true],
          ["Implement a deep copy", false],
          ["Implement " + "x".repeat(512) + " a deep copy", true],
        ] as const) {
          const prompt: Context = { messages: [{ role: "user", content, timestamp: ++now, richText: [content] }] };
          const need = deriveCall(prompt);
          expect(need.task.risks).toEqual(["shared references"]);
          const policy = { ...snapshot.policy, classifier: { ...snapshot.policy.classifier, allowExcerpt } };
          expect(await advisor.advise({ ...input, context: prompt, need, snapshot: { ...snapshot, policy } })).toMatchObject({ riskAssessed: false });
          expect(requests.at(-1)).not.toContain("shared references");
          expect(requests.at(-1)).not.toContain("private/path");
        }
        now += 3_600_000;
        for (const [content, signal] of [
          ["Implement shared cancellation of a download for multiple subscribers of private_channel", "shared cancellation"],
          ["Verifica que una respuesta tardía nunca sobrescriba el resultado más reciente de private_channel", "response ordering"],
          ["Implement an atomic update and roll back all changes on failure in private_channel", "atomic changes"],
        ] as const) {
          const prompt: Context = { messages: [{ role: "user", content, timestamp: ++now, richText: [content] }] };
          const need = deriveCall(prompt);
          expect(await advisor.advise({ ...input, context: prompt, need })).toMatchObject({ source: "judge", riskAssessed: true, floor: 3 });
          const body = requests.at(-1)!;
          expect(body).not.toContain("private_channel");
          expect(JSON.parse(body).state).toMatchObject({ estimatedComplexity: 2, excerpt: expect.stringContaining(signal) });
        }
        now += 3_600_000;
        for (const padding of ["", "x".repeat(512)]) {
          const content = `Implement atomic transfers for private_account. ${padding} Prevent duplicate charges.`;
          const prompt: Context = { messages: [{ role: "user", content, timestamp: ++now, richText: [content] }] };
          const need = deriveCall(prompt);
          expect(need.task.risks).toEqual(["atomic changes", "duplicate effects"]);
          const query = { ...input, context: prompt, need };
          expect(await advisor.advise(query)).toMatchObject({ source: "judge", riskAssessed: !padding });
          expect(await advisor.advise(query)).toMatchObject({ source: "cached", riskAssessed: !padding });
          const body = requests.at(-1)!;
          expect(body).not.toContain("private_account");
          expect(JSON.parse(body).state.excerpt).toBe(padding ? "atomic changes implement" : "atomic changes duplicate effects implement");
        }
      } finally { ledger.close(); }
    },
  });
});

const answer = (choice: string, confidence = .96) => ({ type: "choice", choice, confidence, probabilities: { [choice]: 1 } });
const design = { difficulty: answer("complex", .87), reasoning: answer("high", .85), kind: answer("architecture") };
const standard = { difficulty: answer("standard"), reasoning: answer("medium"), kind: answer("code") };
const uncertain = answer("uncertain");
const observed = {
  difficulty: answer("complex", .92), kind: answer("code", .97),
  reasoning: { ...answer("high", .39), probabilities: { high: .39, medium: .34, deep: .27 } },
};

for (const [mode, answers, route, effort, explanation] of [
  ["approved", design, B, "high", "code 2 → architecture 3"],
  ["auto-high", { level: answer("high") }, B, "high", "code 2 → code 3"],
  ["auto-uncertain", { level: answer("high", .4) }, A, "medium", "Low confidence from stencil/jev-1.16.0"],
  ["strict-zero", design, A, "medium", "Local classification: code 2"],
  ["observed 92/97/39", observed, B, "high", "code 2 → code 3 · Local: reasoning"],
  ["weak-kind", { ...design, kind: answer("architecture", .63) }, B, "high", "code 2 → code 3 · Local: task type"],
  ["weak-difficulty", { ...design, difficulty: answer("standard", .2) }, B, "high", "code 2 → architecture 3 · Local: difficulty"],
  ["disagree", { ...design, reasoning: answer("medium"), kind: uncertain }, B, "high", "code 2 → code 3 · Local: task type"],
  ["difficulty only", { difficulty: answer("complex", .65), reasoning: uncertain, kind: uncertain }, B, "high", "code 2 → code 3 · Local: reasoning, task type"],
  ["reasoning only", { difficulty: uncertain, reasoning: answer("high"), kind: uncertain }, B, "high", "code 2 → code 3 · Local: difficulty, task type"],
  ["kind only", { difficulty: answer("critical", .64), reasoning: answer("deep", .64), kind: answer("test") }, A, "medium", "code 2 → test 2 · Local: difficulty, reasoning"],
  ["routine code", { ...standard, difficulty: answer("standard", .66), reasoning: answer("medium", .36) }, A, "medium", "code 2 → code 2 · Local: reasoning"],
  ["uncertain", { difficulty: uncertain, reasoning: answer("deep", .64), kind: uncertain }, A, "medium", "Low confidence from stencil/jev-1.16.0"],
  ["invalid-kind", { ...design, kind: { ...answer("architecture"), probabilities: { architecture: 1.1 } } }, A, "medium", "Local classification: code 2"],
  ["different-root", design, A, "medium", "Local classification: code 2"],
  ["unapproved", design, A, "medium", "Local classification: code 2"],
  ["missing-oauth", design, A, "medium", "Local classification: code 2"],
  ["risk-standard", standard, A, "medium", "Risk: state isolation · assessed by judge"],
  ["risk-uncertain", { ...standard, difficulty: answer("standard", .35) }, B, "high", "Risk: state isolation · local signal"],
  ["risk-weak-reasoning", { ...standard, reasoning: answer("low", .36) }, B, "high", "Risk: state isolation · local signal"],
  ["risk-weak-kind", { ...standard, kind: uncertain }, B, "high", "Risk: state isolation · local signal"],
  ["critical", { difficulty: answer("simple"), reasoning: uncertain, kind: answer("edit") }, B, "high", "security 4 → security 4 · Local: reasoning, task type"],
] as const) {
  test(`Pass chat and bundled Jev: ${mode} classification controls the actual main route`, async () => {
    const risk = mode.startsWith("risk-");
    const critical = mode === "critical";
    const followUp = mode === "observed 92/97/39";
    const autoThinking = mode.startsWith("auto-");
    const original = globalThis.fetch;
    const calls: string[] = [];
    let request: { body: string; redirect?: RequestRedirect } | undefined;
    const judge = "stencil/jev-1.16.0";
    const root = "https://cloud.stencil.so";
    globalThis.fetch = Object.assign(async (target: string | URL | Request, options?: RequestInit) => {
      const url = target instanceof Request ? target.url : String(target);
      calls.push(url);
      if (url !== `${root}/v1/systemone`) throw new Error("Unapproved network request");
      request = { body: String(options?.body), redirect: options?.redirect };
      return Response.json({ model: "jev-1.16.0", answers });
    }, { preconnect() {} });
    try {
      const { trace, notifications, model } = await sdk("plain", {
        launcher: true, productRouter: true, model: `${A}/shared`, autoThinking,
        prompt: autoThinking ? `Implement the ${mode} subsystem and compare two approaches.` :
          critical ? "Verifica los permisos de private_identifier." :
          risk ? "Implement per-user state isolation for private_identifier." :
          "Revisa un sistema distribuido con concurrencia en private_identifier y explica dos alternativas. Revisa también diseño_privado.",
        async beforePrompt(session) {
          const registry = session.modelRegistry;
          const auth = registry.authStorage;
          auth.usage.reports = async () => null;
          if (mode === "missing-oauth") auth.keys.setRuntime("stencil", "fixture-key");
          else await auth.credentials.set("stencil", { type: "oauth", access: "fixture-pass", refresh: "fixture-only",
            accountId: "fixture", expires: Date.now() + 600_000 });
          cfgNoJudge.override(session.settings, false);
          session.settings.setModelRole("judge", judge);
          const store = new PolicyStore(session.sessionManager.getCwd());
          const grant = (base: string) => ({ enabled: true, billing: "subscription", coverage: "capped-plan",
            hardCapConfirmed: true, originHash: modelOrigin(base)!.originHash });
          store.save(store.read(), policySchema.parse({ version: 1,
            classifier: { selector: "@judge", approvedModel: mode === "unapproved" ? null : judge,
              originHash: modelOrigin(root)!.originHash, allowExcerpt: true },
            providers: { [A]: grant(`https://${A}.invalid`), [B]: grant(`https://${B}.invalid`),
              stencil: { ...grant(mode === "different-root" ? `${root}/other` : `${root}/v1`),
                reserveMode: mode === "strict-zero" ? "strict" : "soft" } },
              models: { [`${A}/shared`]: { tier: 2, speed: .95, enabled: true }, [`${B}/shared`]: { tier: critical ? 4 : 3, speed: .1, enabled: true } },
          }));
          await session.prompt("/auto on");
          await session.prompt("/auto effort auto");
          if (autoThinking) expect(session.configuredThinkingLevel()).toBe("auto");
        },
        async afterPrompt(session) {
          await session.prompt("/auto explain");
          if (followUp) {
            await session.prompt("Haz lo mismo para los demás servicios.");
            await session.prompt("/auto explain");
          }
        },
      });
      const consulted = !["different-root", "unapproved", "missing-oauth", "strict-zero"].includes(mode);
      expect(model?.provider).toBe(ALIAS);
      expect(calls).toEqual(consulted ? [`${root}/v1/systemone`] : []);
      if (autoThinking) {
        expect(Object.keys(JSON.parse(request!.body).questions)).toEqual(["level"]);
      } else if (consulted) {
        expect(request?.redirect).toBe("error");
        const body = JSON.parse(request!.body);
        expect(body.model).toBe("jev-1.16.0");
        if (critical) expect(body.state).toMatchObject({ stage: "intake", estimatedComplexity: 4, kind: "security" });
        else expect(body.state).toEqual({ stage: "intake", estimatedComplexity: 2, kind: "code",
          needsVision: false, excerpt: risk ? "state isolation implement" : "review distributed concurrency" });
        expect(request!.body).not.toContain("private_identifier");
        expect(request!.body).not.toContain("diseño_privado");
      }
      const routes = trace.filter(entry => entry.event === "send").map(entry => [entry.provider, entry.effort]);
      expect(routes).toEqual(followUp ? [[B, "high"], [B, "high"]] : [[route, effort]]);
      expect(notifications.at(-1)).toContain(explanation);
      if (followUp) {
        expect(notifications.at(-2)).toContain(`Judge: ${judge} · ${explanation}`);
        expect(notifications.at(-1)).toContain(`Cached judge: ${judge} · ${explanation}`);
      }
      if (!consulted || mode === "invalid-kind") expect(notifications.at(-1)).not.toContain(judge);
    } finally { globalThis.fetch = original; }
  });
}
