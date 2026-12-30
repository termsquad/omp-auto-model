import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
  id: string; steps: { expectedFloor: number }[];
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
  expect(overcapacity).toBe(true);
}, 30_000);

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

test("invalid sessions fail with a line number and never echo private content", () => {
  const dir = mkdtempSync(join(process.env.HOME!, "compare-"));
  const secret = "private-prompt-918273";
  try {
    const step = { at: 1000, context: { messages: [{ role: "user", timestamp: 1, content: "Fix a typo" }] },
      available: [0], windows: [], expectedFloor: 1, effects: 0 };
    const valid = { version: 1, id: "valid", family: "edit", steps: [step] };
    const cases: { name: string; lines: string[]; line: number; reason: string }[] = [
      { name: "duplicate id", lines: [JSON.stringify(valid), JSON.stringify(valid)], line: 2, reason: "duplicate session id" },
      { name: "pool index", lines: [JSON.stringify({ ...valid, id: "pool", steps: [{ ...step, available: [8] }] })], line: 1, reason: "outside pool" },
      { name: "empty steps", lines: [JSON.stringify({ ...valid, id: "empty", steps: [] })], line: 1, reason: "too_small" },
      { name: "times", lines: [JSON.stringify({ ...valid, id: "times", steps: [step, { ...step }] })], line: 1, reason: "must increase" },
      { name: "non-finite", lines: [`{"version":1,"id":"bad","family":"edit","steps":[{"at":1e400,"context":{"messages":[{"role":"user","timestamp":1,"content":"${secret}"}]},"available":[0],"windows":[],"expectedFloor":1,"effects":0}]}`], line: 1, reason: "invalid_type" },
      { name: "private field", lines: [JSON.stringify({ ...valid, id: "field", steps: [{ ...step, context: {
        messages: [{ role: "user", timestamp: 1, content: "Fix a typo" }],
        tools: [{ name: "x", description: "x", parameters: { [secret]: { bad: true } } }],
      } }] })], line: 1, reason: "invalid_union" },
      { name: "json", lines: [`{"secret":"${secret}"`], line: 1, reason: "invalid JSON" },
    ];
    for (const item of cases) {
      const path = join(dir, `${item.name.replaceAll(" ", "-")}.jsonl`);
      writeFileSync(path, item.lines.join("\n") + "\n");
      const result = run(path);
      expect(result.exitCode).not.toBe(0);
      const output = result.stdout.toString() + result.stderr.toString();
      expect(output).toContain(`line ${item.line}`);
      expect(output).toContain(item.reason);
      expect(output).not.toContain(secret);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);
