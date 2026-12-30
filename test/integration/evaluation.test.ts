import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSessions, runReplay, type ReplaySelector } from "../../bench/compare";
import { selectRoutes } from "../../src/core/decision";

const root = join(import.meta.dir, "../..");
const compare = join(root, "bench/compare.ts");
const fixtures = join(root, "bench/fixtures/sessions.jsonl");

function run(input: string, seed = "42") {
  return Bun.spawnSync([process.execPath, "run", compare, "--mode", "replay", "--input", input, "--seed", seed], {
    cwd: root, stdout: "pipe", stderr: "pipe",
  });
}

type RunResult = { exitCode: number | null; stdout: { toString(): string }; stderr: { toString(): string } };

function parsed(result: RunResult) {
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return JSON.parse(result.stdout.toString()) as {
    seed: number;
    sessions: { id: string; arms: { arm: string; resolution: null; steps: {
      selected: string | null; effort: string | null; floor: number; blocked: boolean; observed_path_only: boolean;
    }[] }[] }[];
    timings: { candidates: number; preparation: { p50Ms: number; p95Ms: number };
      ranking: { p50Ms: number; p95Ms: number } }[];
  };
}

const fixtureSessions = readFileSync(fixtures, "utf8").trim().split("\n").map(line => JSON.parse(line) as {
  id: string; steps: { expectedFloor: number; effects: number }[];
});

test("offline replay is deterministic and keeps the base and candidate paths identical", () => {
  const first = parsed(run(fixtures));
  const second = parsed(run(fixtures));
  expect({ ...first, timings: undefined }).toEqual({ ...second, timings: undefined });
  expect(first.seed).toBe(42);
  expect(first.sessions.map(session => session.id)).toEqual(fixtureSessions.map(session => session.id));
  expect(first.timings).toHaveLength(2);
  expect(first.timings.map(timing => timing.candidates)).toEqual([100, 1000]);
  for (const timing of first.timings) {
    expect(timing.preparation.p50Ms).toBeGreaterThanOrEqual(0);
    expect(timing.preparation.p95Ms).toBeGreaterThanOrEqual(timing.preparation.p50Ms);
    expect(timing.ranking.p95Ms).toBeGreaterThanOrEqual(timing.ranking.p50Ms);
  }
  let overcapacity = false;
  for (const [index, session] of first.sessions.entries()) {
    const source = fixtureSessions[index]!;
    expect(session.arms.map(arm => arm.arm).sort()).toEqual(["base", "candidate", "fixed-capable", "fixed-economy", "rotation"]);
    const base = session.arms.find(arm => arm.arm === "base")!;
    const candidate = session.arms.find(arm => arm.arm === "candidate")!;
    expect(base.steps).toEqual(candidate.steps);
    for (const arm of session.arms) {
      expect(arm.resolution).toBeNull();
      expect(arm.steps).toHaveLength(source.steps.length);
      for (const [stepIndex, step] of arm.steps.entries()) {
        expect(Object.keys(step).sort()).toEqual(["blocked", "effort", "floor", "observed_path_only", "selected"]);
        expect(step.floor).toBe(source.steps[stepIndex]!.expectedFloor);
        if (step.blocked) expect(step.selected).toBeNull();
        else {
          expect(step.selected).toBeString();
          expect(step.effort).toBeString();
          const tier = Number(step.selected!.split("route-")[1]) % 4 + 1;
          if (tier > step.floor) overcapacity = true;
        }
      }
    }
  }
  const rotation = first.sessions.find(session => session.id === "continuation-en-es")!.arms.find(arm => arm.arm === "rotation")!;
  expect(rotation.steps.map(step => step.selected)).toEqual([
    "replay/route-0", "replay/route-1", "replay/route-5", "replay/route-2",
  ]);
  expect(overcapacity).toBe(true);
}, 30_000);

test("fixture effect counters are cumulative and cover repair and incomplete tool batches", () => {
  const effects = new Map(fixtureSessions.map(session => [session.id, session.steps.map(step => step.effects)] as const));
  expect(effects.get("risk-repair-finish")).toEqual([0, 1, 1, 2]);
  expect(effects.get("signed-batch-full-incomplete")).toEqual([1, 1, 2]);
  for (const session of fixtureSessions) {
    const values = session.steps.map(step => step.effects);
    expect(values).toEqual([...values].sort((a, b) => a - b));
  }
});

test("the first divergent choice marks that step and the remainder observed-path-only", () => {
  const output = parsed(run(fixtures));
  for (const session of output.sessions) {
    const base = session.arms.find(arm => arm.arm === "base")!.steps;
    for (const arm of session.arms.filter(arm => arm.arm !== "base")) {
      let diverged = false;
      for (const [index, step] of arm.steps.entries()) {
        if (step.selected !== base[index]!.selected || step.effort !== base[index]!.effort) diverged = true;
        expect(step.observed_path_only).toBe(diverged);
      }
    }
    for (const name of ["fixed-economy", "fixed-capable"]) {
      const steps = session.arms.find(arm => arm.arm === name)!.steps;
      const choices = new Set(steps.filter(step => !step.blocked).map(step => `${step.selected}/${step.effort}`));
      expect(choices.size).toBeLessThanOrEqual(1);
    }
  }
});

test("an exhausted window after the first step blocks the fixed route, not a candidate in another scope", () => {
  const output = parsed(run(fixtures));
  const session = output.sessions.find(item => item.id === "quota-exhausted-scope")!;
  const arm = (name: string) => session.arms.find(item => item.arm === name)!.steps;
  expect(arm("fixed-economy")[0]).toMatchObject({ selected: "replay/route-0", blocked: false });
  expect(arm("fixed-economy")[1]).toMatchObject({ selected: null, blocked: true, observed_path_only: true });
  expect(arm("candidate")[1]).toMatchObject({ blocked: false, observed_path_only: false });
  expect(arm("candidate")[1]!.selected).toBeString();
  expect(arm("candidate")[1]!.selected).not.toBe("replay/route-0");
  expect(arm("fixed-capable")[1]).toMatchObject({ selected: "replay/route-3", blocked: false });
});

test("rotation round-robins over routes eligible at each step in deterministic seeded order", () => {
  const dir = mkdtempSync(join(process.env.HOME!, "compare-"));
  try {
    const context = { messages: [{ role: "user", timestamp: 1, content: "Fix a typo" }] };
    const first = { at: 1_000_000, context, available: [0, 1, 2, 3, 4, 5, 6, 7], windows: [], expectedFloor: 1, effects: 0 };
    const probePath = join(dir, "probe.jsonl");
    writeFileSync(probePath, JSON.stringify({ version: 1, id: "probe", family: "quota", steps: [first] }) + "\n");
    const probe = parsed(run(probePath));
    const rotation = probe.sessions[0]!.arms.find(arm => arm.arm === "rotation")!.steps;
    const firstPick = rotation[0]!.selected;
    expect(firstPick).toBeString();
    const modelId = firstPick!.split("/")[1]!;
    const second = {
      at: 1_001_000, context, available: [0, 1, 2, 3, 4, 5, 6, 7], expectedFloor: 1, effects: 0,
      windows: [{
        scope: { provider: "replay", modelId }, fetchedAt: 1_001_000, remaining: 0,
        resetsAt: 4_601_000, durationMs: 3_600_000, exhausted: true,
      }],
    };
    const path = join(dir, "round-robin.jsonl");
    writeFileSync(path, JSON.stringify({ version: 1, id: "round-robin", family: "quota", steps: [first, second] }) + "\n");
    const output = parsed(run(path));
    const steps = output.sessions[0]!.arms.find(arm => arm.arm === "rotation")!.steps;
    expect(steps[0]).toMatchObject({ selected: firstPick, blocked: false });
    expect(steps[1]!.blocked).toBe(false);
    expect(steps[1]!.selected).toBeString();
    expect(steps[1]!.selected).not.toBe(firstPick);
    expect(parsed(run(path)).sessions).toEqual(output.sessions);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

function divergingSelector(mode: "order" | "rejections" | "output-limit"): ReplaySelector {
  let dynamicCalls = 0;
  return (input, limits) => {
    const routes = selectRoutes(input, limits);
    if (!input.reject) return routes;
    dynamicCalls += 1;
    if (dynamicCalls % 2 !== 0) return routes;
    if (mode === "order" && routes.length > 1) return [routes[1]!, routes[0]!, ...routes.slice(2)];
    if (mode === "rejections") {
      input.reject?.("replay/route-injected", "injected");
      return routes;
    }
    if (mode === "output-limit" && routes.length) {
      const [first, ...rest] = routes;
      return [{ ...first!, outputLimit: first!.outputLimit + 1 }, ...rest];
    }
    return routes;
  };
}

test("selector parity detects route order, rejection and output-limit divergence", () => {
  const sessions = readSessions(fixtures).slice(0, 1);
  expect(() => runReplay(sessions, 42)).not.toThrow();
  for (const mode of ["order", "rejections", "output-limit"] as const) {
    expect(() => runReplay(sessions, 42, divergingSelector(mode))).toThrow(/selector parity mismatch/);
  }
});

test("replay schema accepts string and numeric quota window ids", () => {
  const dir = mkdtempSync(join(process.env.HOME!, "compare-"));
  try {
    const context = { messages: [{ role: "user", timestamp: 1, content: "Fix a typo" }] };
    const windows = [
      { scope: { provider: "replay", modelId: "route-0" }, fetchedAt: 1_000_000, remaining: 0.5, resetsAt: 4_600_000,
        durationMs: 3_600_000, exhausted: false, windowId: 3_600_000 },
      { scope: { provider: "replay", modelId: "route-1" }, fetchedAt: 1_000_000, remaining: 0.5, resetsAt: 4_600_000,
        durationMs: 3_600_000, exhausted: false, windowId: "5h" },
    ];
    const path = join(dir, "window-ids.jsonl");
    writeFileSync(path, JSON.stringify({ version: 1, id: "window-ids", family: "quota",
      steps: [{ at: 1_000_000, context, available: [0, 1], windows, expectedFloor: 1, effects: 0 }] }) + "\n");
    const output = parsed(run(path));
    expect(output.sessions).toHaveLength(1);
    expect(output.sessions[0]!.arms[0]!.steps[0]!.blocked).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("changing only a future step never changes the replay prefix", () => {
  const dir = mkdtempSync(join(process.env.HOME!, "compare-"));
  try {
    const context = { messages: [{ role: "user", timestamp: 1, content: "Fix a typo" }] };
    const first = { at: 1_000_000, context, available: [0, 1, 2, 3], windows: [], expectedFloor: 1, effects: 0 };
    const quiet = { at: 1_001_000, context, available: [0, 1, 2, 3], windows: [], expectedFloor: 1, effects: 0 };
    const exhausted = { at: 1_001_000, context, available: [0, 1, 2, 3], expectedFloor: 1, effects: 0, windows: [{
      scope: { provider: "replay", modelId: "route-0" }, fetchedAt: 1_001_000, remaining: 0,
      resetsAt: 4_601_000, durationMs: 3_600_000, exhausted: true,
    }] };
    const path = join(dir, "sessions.jsonl");
    writeFileSync(path, [
      { version: 1, id: "quiet", family: "quota", steps: [first, quiet] },
      { version: 1, id: "exhausted", family: "quota", steps: [first, exhausted] },
    ].map(item => JSON.stringify(item)).join("\n") + "\n");
    const output = parsed(run(path));
    const [left, right] = output.sessions;
    for (let arm = 0; arm < left!.arms.length; arm++) {
      expect(left!.arms[arm]!.steps[0]).toEqual(right!.arms[arm]!.steps[0]);
    }
    expect(left!.arms[0]!.steps[1]).not.toEqual(right!.arms[0]!.steps[1]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.each(["message", "quota"] as const)("replay rejects %s evidence after the step clock", kind => {
  const dir = mkdtempSync(join(process.env.HOME!, "compare-clock-"));
  try {
    const path = join(dir, "clock.jsonl");
    const step = (at: number) => ({
      at, available: [0], expectedFloor: 1, effects: 0,
      context: { messages: [{ role: "user", timestamp: at, content: "Fix a typo" }] },
      windows: [{ scope: { provider: "replay" }, fetchedAt: at, remaining: .5, exhausted: false }],
    });
    const first = step(1_000);
    const second = step(2_000);
    if (kind === "message") second.context.messages[0]!.timestamp++;
    else second.windows[0]!.fetchedAt++;
    writeFileSync(path, JSON.stringify({ version: 1, id: "clock", family: "edit", steps: [first, second] }) + "\n");
    expect(() => readSessions(path)).toThrow(`Session line 1: step 2 ${kind} timestamp is after the step clock`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("invalid sessions fail with a line number and never echo private content", () => {
  const dir = mkdtempSync(join(process.env.HOME!, "compare-"));
  try {
    const canary = (name: string) => `private-${name}-918273`;
    const step = (content: string, overrides: Record<string, unknown> = {}) => ({
      at: 1000,
      context: { messages: [{ role: "user", timestamp: 1, content }] },
      available: [0], windows: [], expectedFloor: 1, effects: 0, ...overrides,
    });
    const valid = { version: 1, id: "valid", family: "edit", steps: [step("Fix a typo")] };
    const duplicateCanary = canary("duplicate");
    const poolCanary = canary("pool");
    const emptyCanary = canary("empty");
    const timesCanary = canary("times");
    const nonFiniteCanary = canary("nonfinite");
    const privateCanary = canary("private");
    const credentialCanary = canary("credential");
    const endpointCanary = canary("endpoint");
    const endpointValueCanary = canary("endpoint-value");
    const effectsCanary = canary("effects");
    const jsonCanary = canary("json");
    const cases: { name: string; lines: string[]; line: number; reason: string; canary: string }[] = [
      { name: "duplicate id", canary: duplicateCanary, line: 2, reason: "duplicate session id",
        lines: [JSON.stringify({ ...valid, steps: [step(duplicateCanary)] }), JSON.stringify({ ...valid, steps: [step(duplicateCanary)] })] },
      { name: "pool index", canary: poolCanary, line: 1, reason: "outside pool",
        lines: [JSON.stringify({ ...valid, id: "pool", steps: [step(poolCanary, { available: [8] })] })] },
      { name: "empty steps", canary: emptyCanary, line: 1, reason: "too_small",
        lines: [JSON.stringify({ ...valid, id: `empty-${emptyCanary}`, steps: [] })] },
      { name: "times", canary: timesCanary, line: 1, reason: "must increase",
        lines: [JSON.stringify({ ...valid, id: "times", steps: [step(timesCanary), step(timesCanary)] })] },
      { name: "non-finite", canary: nonFiniteCanary, line: 1, reason: "invalid_type",
        lines: [`{"version":1,"id":"bad","family":"edit","steps":[{"at":1e400,"context":{"messages":[{"role":"user","timestamp":1,"content":"${nonFiniteCanary}"}]},"available":[0],"windows":[],"expectedFloor":1,"effects":0}]}`] },
      { name: "private field", canary: privateCanary, line: 1, reason: "invalid_union",
        lines: [JSON.stringify({ ...valid, id: "field", steps: [step("Fix a typo", { context: {
          messages: [{ role: "user", timestamp: 1, content: "Fix a typo" }],
          tools: [{ name: "x", description: "x", parameters: { [privateCanary]: { bad: true } } }],
        } })] })] },
      { name: "credential field", canary: credentialCanary, line: 1, reason: "sensitive field",
        lines: [JSON.stringify({ ...valid, id: "credential", steps: [step("Fix a typo", { context: {
          messages: [
            { role: "user", timestamp: 1, content: "Fix a typo" },
            { role: "assistant", timestamp: 2, stopReason: "toolUse", provider: "replay", api: "openai-completions", model: "route-2",
              content: [{ type: "toolCall", id: "t1", name: "write", arguments: { apiKey: credentialCanary },
                thoughtSignature: credentialCanary, rawBlock: credentialCanary, customWireName: credentialCanary }] },
          ],
        } })] })] },
      { name: "endpoint field", canary: endpointCanary, line: 1, reason: "sensitive field",
        lines: [JSON.stringify({ ...valid, id: "endpoint-field", steps: [step("Fix a typo", { context: {
          messages: [{ role: "user", timestamp: 1, content: "Fix a typo" }],
          tools: [{ name: "x", description: "x", parameters: { baseUrl: `https://api.example.com/${endpointCanary}` } }],
        } })] })] },
      { name: "endpoint value", canary: endpointValueCanary, line: 1, reason: "endpoint value",
        lines: [JSON.stringify({ ...valid, id: "endpoint-value", steps: [step("Fix a typo", { context: {
          messages: [
            { role: "user", timestamp: 1, content: "Fix a typo" },
            { role: "assistant", timestamp: 2, stopReason: "toolUse",
              content: [{ type: "toolCall", id: "t1", name: "write", arguments: { target: `https://api.example.com/${endpointValueCanary}` } }] },
          ],
        } })] })] },
      { name: "effects", canary: effectsCanary, line: 1, reason: "must be cumulative",
        lines: [JSON.stringify({ ...valid, id: "effects", steps: [step(effectsCanary, { effects: 2 }), step(effectsCanary, { at: 2000, effects: 1 })] })] },
      { name: "json", canary: jsonCanary, line: 1, reason: "invalid JSON",
        lines: [`{"secret":"${jsonCanary}"`] },
    ];
    for (const item of cases) {
      const path = join(dir, `${item.name.replaceAll(" ", "-")}.jsonl`);
      writeFileSync(path, item.lines.join("\n") + "\n");
      const result = run(path);
      expect(result.exitCode).not.toBe(0);
      const output = result.stdout.toString() + result.stderr.toString();
      expect(output).toContain(`line ${item.line}`);
      expect(output).toContain(item.reason);
      expect(output).not.toContain(item.canary);
      expect(output).not.toContain("api.example.com");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);
