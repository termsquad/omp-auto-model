import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { policySchema } from "../../src/core/policy";
import { modelOrigin } from "../../src/host/catalog";
import { PolicyStore } from "../../src/runtime/policy-store";
import { A, ALIAS, B, CALL_ID } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

async function selectAuto(session: AgentSession) {
  const store = new PolicyStore(session.sessionManager.getCwd());
  store.save(store.read(), policySchema.parse({ version: 1,
    providers: Object.fromEntries([A, B].map(provider => [provider, {
      enabled: true, originHash: modelOrigin(`https://${provider}.invalid`)!.originHash,
      billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true,
    }])),
    models: { [`${A}/shared`]: { enabled: true, tier: 3, speed: 1 }, [`${B}/shared`]: { enabled: true, tier: 3, speed: .1 } },
  }));
  await session.prompt("/auto on");
  expect(session.model?.provider).toBe(ALIAS);
}
const launcher = { launcher: true, productRouter: true, model: `${A}/shared`, prompt: "Fix a typo", beforePrompt: selectAuto };

async function selectTieredAuto(session: AgentSession) {
  await selectAuto(session);
  const store = new PolicyStore(session.sessionManager.getCwd());
  const snapshot = store.read();
  store.save(snapshot, { ...snapshot.policy, models: {
    [`${A}/shared`]: { tier: 2, speed: .8, enabled: true },
    [`${B}/shared`]: { tier: 3, speed: .6, enabled: true },
  } });
  await session.prompt("/auto effort auto");
}

test("a queued continuation drains in order while Auto remains the saved main model", async () => {
  const { trace, messages, sessionId, model } = await sdk("plain", { ...launcher,
    async onSendA(call, session) {
      if (call === 1) await session.followUp("Sí, continúa");
    },
    async afterPrompt(session) { await session.waitForIdle(); },
  });
  expect(messages.filter(message => message.role === "user").map(message => message.content)).toEqual([
    [{ type: "text", text: "Fix a typo" }], [{ type: "text", text: "Sí, continúa" }],
  ]);
  expect(trace.filter(entry => entry.event === "send").map(entry => [entry.provider, entry.id])).toEqual([[A, sessionId], [A, sessionId]]);
  expect(model?.provider).toBe(ALIAS);
});

test("moving back to a branch drops a departed pin; reopening a session restores Auto and its transcript", async () => {
  let originalSession = "";
  const { trace, sessionId } = await sdk("plain", { ...launcher, persist: true,
    async afterPrompt(session) {
      const manager = session.sessionManager;
      originalSession = manager.getSessionId();
      const leaf = manager.getLeafId()!;
      await session.prompt("/auto effort high");
      await session.prompt("Fix the second typo");
      expect((await session.navigateTree(leaf, { requireIdle: true })).cancelled).toBe(false);
      await session.prompt("Fix the alternate typo");
      const saved = manager.getSessionFile()!;
      expect(await session.newSession()).toBe(true);
      expect(manager.getSessionId()).not.toBe(originalSession);
      await session.setModel(session.modelRegistry.find(A, "shared")!, "default", { persist: false });
      expect(session.model?.provider).toBe(A);
      expect(await session.switchSession(saved)).toBe(true);
      expect(session.model?.provider).toBe(ALIAS);
      expect(session.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("alternate typo"))).toBe(true);
      expect(session.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("second typo"))).toBe(false);
      await session.prompt("Sí, continúa");
    },
  });
  expect(sessionId).toBe(originalSession);
  const sends = trace.filter(entry => entry.event === "send");
  expect(sends.map(entry => entry.id)).toEqual(Array(4).fill(originalSession));
  expect(sends[1]?.effort).toBe("high");
  expect([sends[2]?.effort, sends[3]?.effort]).toEqual([sends[0]?.effort, sends[0]?.effort]);
});

test("a saved Auto effort pin survives reopening its branch; diagnostics and reload never switch a manual model", async () => {
  const { trace, notifications } = await sdk("plain", { ...launcher, persist: true,
    async afterPrompt(session) {
      await session.prompt("/auto effort high");
      await session.prompt("Fix the second typo");
      await session.prompt("/auto explain");
      const manager = session.sessionManager;
      const saved = manager.getSessionFile()!;
      const entries = manager.getBranch().filter(entry => entry.type === "custom" && entry.customType === "omp-auto-model:task");
      expect(entries.length).toBeGreaterThan(0);
      expect(JSON.stringify(entries)).not.toContain("second typo");
      await session.newSession();
      await session.switchSession(saved);
      await session.prompt("Sí, continúa");
      await session.prompt("/auto status");
      await session.setModel(session.modelRegistry.find(A, "shared")!, "default", { persist: false });
      const store = new PolicyStore(manager.getCwd());
      const snapshot = store.read();
      snapshot.policy.routing.outputTokenCap = 2048;
      store.save(snapshot, snapshot.policy);
      await session.prompt("/auto config reload");
      expect(store.read().policy.aliasHint?.maxTokens).toBe(2048);
      expect(session.model?.provider).toBe(A);
      await session.prompt("/auto status");
    },
  });
  expect(trace.filter(e => e.event === "send").map(e => e.effort)).toEqual(["low", "high", "high"]);
  const text = notifications.join("\n");
  for (const fragment of ["Top routes", "Task:", "Estimated next action:", "Weights:", "Routing:", "Active limits:", "Manual"]) {
    expect(text).toContain(fragment);
  }
});

test("successive Spotlight reductions preserve the task and re-route only the main inferences", async () => {
  const followUps = ["Refactor the event model", "Verify the event list", "Fix a typo"];
  let rankings = 0;
  const { trace, sessionId, hostErrors } = await sdk("plain", {
    ...launcher, spotlight: true, prompt: "Fix a typo. Use the release tag CEDAR-27 throughout this project.",
    beforePrompt: selectTieredAuto,
    async afterPrompt(session) {
      const initial = session.messages.findLast(message => message.role === "assistant");
      if (initial?.role !== "assistant") throw new Error("Missing synthetic assistant response");
      const manager = session.sessionManager;
      const observation = "observation sample row\n".repeat(2200);
      for (const [round, next] of followUps.entries()) {
        for (let page = 0; page < 4; page++) {
          const toolCallId = `spotlight-fixture-${round}-${page}`;
          const timestamp = Date.now();
          manager.appendMessage({ role: "user", content: `Read synthetic page ${round}-${page}`, timestamp });
          manager.appendMessage({ ...initial, content: [{ type: "toolCall", id: toolCallId, name: "fixture_noise", arguments: { page } }], stopReason: "toolUse" });
          manager.appendMessage({ role: "toolResult", toolCallId, toolName: "fixture_noise", timestamp, isError: false,
            content: [{ type: "text", text: `Fixture page ${round}-${page}\n${observation}` }] });
          manager.appendMessage({ ...initial, content: [{ type: "text", text: `Synthetic page ${round}-${page} processed.` }] });
        }
        const result = await session.compactSpotlight("Keep the release tag and recent observations", {
          targetTokens: 7_000,
          spotlightClient: { async rank(request) {
            rankings++;
            expect(request.items.some(item => item.includes(`Fixture page ${round}-`) || item.includes(`synthetic page ${round}-`))).toBe(true);
            const scores = Object.fromEntries(Object.keys(request.questions).map(id => [id, request.items.map(() => .1)]));
            return { scores, inputTokens: 125, costUsd: 0, ms: 1, requestId: `local-spotlight-${round}` };
          } },
        });
        expect(result.usedSpotlight).toBe(true);
        expect(result.tokensFreed).toBeGreaterThan(0);
        expect(session.model?.provider).toBe(ALIAS);
        expect(session.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("CEDAR-27"))).toBe(true);
        await session.prompt(next);
      }
    },
  });
  expect(hostErrors).toEqual([]);
  expect(rankings).toBe(followUps.length);
  const sends = trace.filter(entry => entry.event === "send");
  expect(sends.map(entry => [entry.provider, entry.role, entry.id, entry.effort])).toEqual([
    [A, "main", sessionId, "low"], [B, "main", sessionId, "high"],
    [A, "main", sessionId, "medium"], [A, "main", sessionId, "low"],
  ]);
  for (const { calls, results } of sends) {
    expect(results).toEqual(calls);
    expect(results).toHaveLength(new Set(results).size);
  }
});

test("a local risk favors a stronger first inference but does not require one or carry into unrelated work", async () => {
  const { trace, notifications } = await sdk("plain", {
    ...launcher, beforePrompt: selectTieredAuto,
    prompt: "Implement snapshots. Changes to previous results must not affect later calls.",
    async afterPrompt(session) {
      await session.prompt("/auto explain");
      await session.prompt("Sí, continúa");
      await session.prompt("Implement sorting without mutating the input.");
      const store = new PolicyStore(session.sessionManager.getCwd());
      const snapshot = store.read();
      snapshot.policy.models[`${B}/shared`]!.enabled = false;
      store.save(snapshot, snapshot.policy);
      await session.prompt("Write tests to verify state isolation between sessions.");
    },
  });
  expect(notifications.join("\n")).toContain("Risk: shared references · local signal");
  expect(trace.filter(e => e.event === "send").map(e => [e.provider, e.effort])).toEqual([
    [B, "high"], [B, "high"], [A, "medium"], [A, "high"],
  ]);
});

test("compound work escalates, terse approval continues it, and new tasks can immediately change effort", async () => {
  const { trace, notifications, sessionId } = await sdk("plain", {
    ...launcher, beforePrompt: selectTieredAuto,
    prompt: "Rename the menu and implement concurrent bookings without duplicate charges.",
    async afterPrompt(session) {
      await session.prompt("/auto explain");
      await session.prompt("Perfecto, sigue.");
      await session.prompt("Cambia solo el título de las reservas concurrentes.");
      await session.prompt("Implement a table of concurrent bookings by day.");
      await session.prompt("Verify that atomic changes to a batch cannot send duplicate notifications.");
    },
  });
  expect(notifications.join("\n")).toContain("Risk: concurrent writes, duplicate effects · local signal");
  expect(trace.filter(e => e.event === "send").map(e => [e.id, e.provider, e.effort])).toEqual([
    [sessionId, B, "high"], [sessionId, B, "high"], [sessionId, A, "low"], [sessionId, A, "medium"], [sessionId, B, "high"],
  ]);
});

test("length ends the inference; only an explicit continuation favors a larger output route", async () => {
  const { trace } = await sdk("truncated", { ...launcher, beforePrompt: selectTieredAuto,
    async afterPrompt(session) {
      expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "length" });
      await session.prompt("Sí, continúa");
      await session.prompt("Fix another typo");
    },
  });
  expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual([A, B, A]);
});

for (const persistent of [false, true]) {
  test(`identical check is blocked before execution, recovery is bounded (persistent=${persistent})`, async () => {
    const { trace, messages } = await sdk(persistent ? "persistent-check" : "duplicate-check", {
      ...launcher, prompt: "Implement validation", async beforePrompt(session) {
        await selectTieredAuto(session);
        const store = new PolicyStore(session.sessionManager.getCwd());
        const snapshot = store.read();
        snapshot.policy.providers[B]!.budget = { period: "day", maxRequests: 1, reserveRecoveryRequests: 1, reserveUsd: 0, reserveFor: [] };
        store.save(snapshot, snapshot.policy);
      },
      async afterPrompt(session) {
        expect(session.messages.at(-1)).toMatchObject(persistent
          ? { role: "assistant", stopReason: "aborted", errorMessage: expect.stringContaining("tool loop") }
          : { role: "assistant", stopReason: "stop", provider: B });
        await session.prompt("Fix another typo");
      },
    });
    expect(trace.filter(e => e.event === "effect")).toEqual([{ event: "effect", id: "check-0" }]);
    expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual([A, A, B, A]);
    expect(messages.filter(m => m.role === "toolResult").map(r => r.isError)).toEqual(persistent ? [false, true, true] : [false, true]);
  });
}

test("a manual conversation retains native tool behavior even with two identical checks", async () => {
  const { trace } = await sdk("duplicate-check", { launcher: true, productRouter: true, model: `${A}/shared` });
  expect(trace.filter(e => e.event === "effect").map(e => e.id)).toEqual(["check-0", "check-1"]);
});

test("a failed check promotes the next inference once, but a new task releases the recovery model", async () => {
  const { trace, messages, model, notifications } = await sdk("failed-check", {
    ...launcher, prompt: "Implementa una función que devuelva el segundo número mayor.",
    beforePrompt: selectTieredAuto,
    async afterPrompt(session) {
      await session.prompt("/auto explain");
      await session.prompt("Sí, continúa");
      await session.prompt("Corrige la errata en el título");
    },
  });
  expect(model?.provider).toBe(ALIAS);
  expect(trace.filter(entry => entry.event === "effect")).toEqual([{ event: "effect", id: CALL_ID }]);
  expect(messages.filter(m => m.role === "toolResult")).toMatchObject([{ toolCallId: CALL_ID, isError: true }]);
  expect(trace.filter(entry => entry.event === "send")).toMatchObject([
    { provider: A, effort: "medium", results: [] },
    { provider: B, effort: "high", results: [CALL_ID], calls: [CALL_ID] },
    { provider: B, results: [CALL_ID] },
    { provider: A, effort: "low", results: [CALL_ID] },
  ]);
  expect(notifications.at(-1)).toContain("recover");
});

test("OMP rejects missing arguments before the effect; Auto recovers on a stronger route", async () => {
  const { trace, notifications, messages } = await sdk("invalid-call", {
    ...launcher, prompt: "Implement an index.", beforePrompt: selectTieredAuto,
    async afterPrompt(session) { await session.prompt("/auto explain"); },
  });
  expect(messages.filter(m => m.role === "toolResult")).toMatchObject([{ toolCallId: CALL_ID, isError: true }]);
  expect(trace.filter(e => e.event === "effect")).toHaveLength(0);
  expect(notifications.join("\n")).toContain("Failed tool: invocation");
  expect(trace.filter(e => e.event === "send").map(e => [e.provider, e.effort])).toEqual([[A, "medium"], [B, "high"]]);
});

test("a missing runner does not spend the debugging route or repeat the failed tool", async () => {
  const { trace, notifications } = await sdk("environment-check", {
    ...launcher, prompt: "Implement input validation.", beforePrompt: selectTieredAuto,
    async afterPrompt(session) {
      await session.prompt("/auto explain");
      await session.prompt("Do the same for the output.");
      await session.prompt("Write tests to prevent duplicate payments.");
      await session.prompt("Haz lo mismo para los demás endpoints.");
    },
  });
  expect(notifications.join("\n")).toContain("Failed tool: environment");
  expect(trace.filter(e => e.event === "effect")).toHaveLength(1);
  expect(trace.filter(e => e.event === "send").map(e => [e.provider, e.effort])).toEqual([
    [A, "medium"], [A, "medium"], [A, "medium"], [B, "high"], [B, "high"],
  ]);
});

test("native stdio MCP survives a before-output failover without running its effect twice", async () => {
  const { trace, sessionId, messages } = await sdk("mcp-quota", { ...launcher, allowedMcp: true,
    async afterPrompt(session) {
      expect(readFileSync(join(session.sessionManager.getCwd(), "mcp-effect.txt"), "utf8")).toBe("effect\n");
    },
  });
  expect(trace.filter(entry => entry.event === "send")).toMatchObject([
    { provider: A, id: sessionId, results: [] },
    { provider: A, id: sessionId, results: [CALL_ID] },
    { provider: B, id: sessionId, results: [CALL_ID] },
  ]);
  expect(messages.filter(message => message.role === "toolResult")).toMatchObject([{ toolCallId: CALL_ID, isError: false }]);
  expect(trace.filter(entry => entry.event === "turn").at(-1)).toMatchObject({ provider: B, stop: "stop" });
}, 10_000);

test("timeout after thinking starts is terminal and does not replay a tool call", async () => {
  const { trace } = await sdk("transport-cut", launcher);
  expect(trace.filter(entry => entry.event === "send").map(entry => entry.provider)).toEqual([A, A]);
  expect(trace.filter(entry => entry.event === "effect")).toEqual([{ event: "effect", id: CALL_ID }]);
  expect(trace.filter(entry => entry.event === "turn").map(entry => entry.stop)).toEqual(["toolUse", "aborted"]);
});
