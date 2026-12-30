import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cfgPrewalkAuto } from "@oh-my-pi/pi-coding-agent/session/settings";
import { PolicyStore } from "../../src/runtime/policy-store";
import { inspectFixture } from "../fixtures/cli-contract";
import { A, ALIAS, B } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

test("failed inspection setup removes partial fixture files without masking the error", () => {
  const failure = new Error("Inspection fixture setup failed");
  let fixtureDir: string | undefined;
  const save = spyOn(PolicyStore.prototype, "save").mockImplementation(function (this: PolicyStore) {
    fixtureDir = dirname(dirname(this.directory));
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(join(this.directory, "partial"), "fixture");
    throw failure;
  });
  try {
    expect(() => inspectFixture()).toThrow(failure);
    expect(fixtureDir && existsSync(fixtureDir)).toBe(false);
  } finally {
    save.mockRestore();
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test("launcher routes each inference, then releases the same conversation to a manual choice", async () => {
  const { trace, sessionId, hostErrors } = await sdk("continuity", {
    launcher: true, spotlight: true, autoThinking: true,
    async afterPrompt(session) {
      expect(session.model?.provider).toBe(ALIAS);
      expect(session.isSpotlightCompactionAvailable()).toBe(false);
      expect(session.configuredThinkingLevel()).toBe("auto");
      await session.applyAgentModelChange({ kind: "main", patterns: [`${A}/shared`] });
      await session.prompt("Continue manually");
      const entries = session.sessionManager.getEntries();
      expect(entries.filter(entry => entry.type === "custom" && entry.customType === "spotlight:session")).toHaveLength(1);
    },
  });
  expect(hostErrors).toEqual([]);
  const manual = trace.findIndex(e => e.event === "start" && e.selected === `${A}/shared`);
  expect(manual).toBeGreaterThan(0);
  expect(trace.slice(0, manual).filter(e => e.event === "send" && e.role !== "main")).toEqual([]);
  expect(trace.filter(e => e.event === "send" && e.role === "main")).toMatchObject([
    { provider: A, id: sessionId, effort: "low" },
    { provider: B, id: sessionId, effort: "high", results: ["call_contract_7"] },
    { provider: A, id: sessionId, results: ["call_contract_7"] },
  ]);
  expect(trace.filter(e => e.event === "alias" && e.role === "main")).toHaveLength(2);
  expect(trace.filter(e => e.event === "effect")).toEqual([{ event: "effect", id: "call_contract_7" }]);
});

test("a child session cannot borrow Auto or have its own Prewalk disarmed by the launcher", async () => {
  const { trace } = await sdk("plain", {
    taskDepth: 1, launcher: true,
    async beforePrompt(session) {
      expect(session.agentKind).toBe("sub");
      expect(session.armPrewalk(session.modelRegistry.find(B, "shared")!)).toBe(true);
    },
    async afterPrompt(session) {
      expect(session.getPrewalkState()?.target.provider).toBe(B);
    },
  });
  expect(trace.filter(e => e.event === "send")).toEqual([]);
});

test("launcher disarms a pending SDK handoff between todo and write without stopping bash", async () => {
  const { trace, model, sideResult, notices } = await sdk("handoff-launcher", {
    launcher: true, allowed: [A],
    async afterPrompt(session) {
      expect(session.getPrewalkState()).toBeUndefined();
      expect(cfgPrewalkAuto.get(session.settings)).toBe("off");
    },
  });
  expect(model?.provider).toBe(ALIAS);
  expect(notices).toEqual([]);
  expect(trace.filter(e => e.event === "write-effect")).toEqual([{ event: "write-effect", id: "call_contract_7" }]);
  expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual([A, A, A, A]);
  expect(trace.filter(e => e.event === "turn").at(-1)).toMatchObject({ selected: `${ALIAS}/auto`, stop: "stop" });
  expect(sideResult).toMatchObject({ cancelled: false, output: expect.stringContaining("side finished") });
});

test.each(["suggest", "on", "escalate"] as const)("launcher defers late Prewalk with auto=%s only while Auto is selected", async prewalkAuto => {
  const { trace, sideResult, notices } = await sdk("handoff-late", {
    launcher: true, allowed: [A], prewalkAuto,
    async afterPrompt(session) {
      expect(session.model?.provider).toBe(ALIAS);
      expect(session.getPrewalkState()).toBeUndefined();
      await session.setModelTemporary(session.modelRegistry.find(B, "shared")!);
      expect(cfgPrewalkAuto.get(session.settings)).toBe(prewalkAuto);
      await session.prompt("Continue on my explicit choice");
    },
  });
  expect(notices).toEqual([]);
  expect(trace.filter(e => e.event === "write-effect")).toEqual([{ event: "write-effect", id: "call_contract_7" }]);
  const manual = trace.findIndex(e => e.event === "start" && e.selected === `${B}/shared`);
  expect(manual).toBeGreaterThan(0);
  expect(trace.slice(0, manual).filter(e => e.event === "send").map(e => e.provider)).toEqual([A, A, A, A]);
  expect(trace.slice(0, manual).filter(e => e.event === "external-handoff")).toEqual([]);
  expect(trace.slice(manual).filter(e => e.event === "alias")).toEqual([]);
  expect(trace.slice(manual)).toContainEqual({ event: "physical-dispatch", provider: B });
  expect(sideResult).toMatchObject({ cancelled: false, output: expect.stringContaining("side finished") });
});

test("launcher veto stops only the next request when a non-Prewalk native fallback escapes Auto", async () => {
  const { trace, sideResult, notices } = await sdk("handoff-escaped", {
    launcher: true, allowed: [A],
    async beforePrompt(session) {
      const detach = session.agent.addBeforeModelCallHook(async (_signal, context) => {
        if (!context.messages.some(message => message.role === "toolResult" && message.toolName === "write")) return;
        detach();
        await session.setModelTemporary(session.modelRegistry.find(B, "shared")!, undefined, { ephemeral: true });
      });
      session.addDisposer(detach);
    },
    async afterPrompt(session) {
      expect(session.model?.provider).toBe(B);
      await session.setModelTemporary(session.modelRegistry.find(B, "shared")!);
      await session.prompt("Continue on my explicit choice");
    },
  });
  expect(notices).toEqual([expect.stringContaining("Auto stopped")]);
  const manual = trace.findIndex(e => e.event === "start" && e.selected === `${B}/shared`);
  expect(manual).toBeGreaterThan(0);
  expect(trace.slice(0, manual).filter(e => e.event === "send").map(e => e.provider)).toEqual([A, A]);
  expect(trace.filter(e => e.event === "write-effect")).toEqual([{ event: "write-effect", id: "call_contract_7" }]);
  expect(trace.slice(manual)).toContainEqual({ event: "physical-dispatch", provider: B });
  expect(sideResult).toMatchObject({ cancelled: false, output: expect.stringContaining("side finished") });
});

test("plan-yolo does not spend on a protected Auto run; its native physical selection is not blocked", async () => {
  const { trace, notices } = await sdk("plain", {
    launcher: true, planYolo: true,
    async afterPrompt(session) {
      expect(session.planYoloConfigured).toBe(true);
      await session.setModelTemporary(session.modelRegistry.find(B, "shared")!);
      await session.prompt("Use native plan mode manually");
    },
  });
  expect(notices).toEqual([expect.stringContaining("--plan-yolo")]);
  expect(trace.filter(e => e.event === "alias" && e.role === "main")).toEqual([]);
  expect(trace.filter(e => e.event === "send" && e.role === "main")).toMatchObject([{ provider: B }]);
});

test("native Prewalk can arm and switch after Auto disarmed it in the same conversation", async () => {
  const { trace, model, sideResult, notices } = await sdk("handoff-manual", {
    launcher: true, allowed: [B],
    async beforePrompt(session) {
      expect(session.armPrewalk(session.modelRegistry.find(B, "shared")!)).toBe(true);
      await session.prompt("Start under Auto");
      expect(session.model?.provider).toBe(ALIAS);
      expect(session.getPrewalkState()).toBeUndefined();
      await session.setModelTemporary(session.modelRegistry.find(A, "shared")!);
    },
  });
  expect(notices).toEqual([]);
  expect(model?.provider).toBe(B);
  const manual = trace.findIndex(e => e.event === "start" && e.selected === `${A}/shared`);
  expect(manual).toBeGreaterThan(0);
  expect(trace.slice(manual).filter(e => e.event === "alias")).toEqual([]);
  expect(trace.slice(manual)).toContainEqual({ event: "external-handoff", provider: B, role: "prewalk" });
  expect(trace.slice(manual)).toContainEqual({ event: "physical-dispatch", provider: B });
  expect(sideResult).toMatchObject({ cancelled: false, output: expect.stringContaining("side finished") });
});
