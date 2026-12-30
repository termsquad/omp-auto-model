import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "../../bench/fixtures";
import { policySchema } from "../../src/core/policy";
import { normalizeQuota, type QuotaWindow } from "../../src/core/quota";
import { computeStats } from "../../src/ui/stats";
import { modelOrigin } from "../../src/host/catalog";
import { UsageLedger } from "../../src/runtime/ledger";
import {
  ObservationStore, OBSERVATION_NOTICE, OBSERVATION_RETENTION_DAYS, OBSERVATION_WARNING,
  type ObservationBatch, type ObservationTask,
} from "../../src/runtime/observations";
import { PolicyStore } from "../../src/runtime/policy-store";
import { A, B } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

const root = join(import.meta.dir, "../..");
const historyDir = (agentDir: string) => join(agentDir, "omp-auto-model");
const historyPath = (agentDir: string) => join(historyDir(agentDir), "history.sqlite");

function tempDir(prefix: string) {
  return mkdtempSync(join(process.env.HOME!, prefix));
}

function sampleBatch(taskId: string, callId: string, now = Date.now(), ordinal = 1): ObservationBatch {
  return {
    task: { taskId, startedAt: now, lastActivityAt: now, rootKind: "edit", complexity: 1, status: "open" },
    calls: [{ callId, taskId, sequence: 1, phase: "intake", effectiveKind: "edit", floor: 1, profile: "auto",
      pin: false, source: "local", classificationMs: 0, quotaMs: 0, selectionMs: 0, totalMs: 1,
      base: { key: "a".repeat(64), effort: "low", tier: 2 }, effective: { key: "a".repeat(64), effort: "low", tier: 2 } }],
    attempts: [{ callId, ordinal, purpose: "main", providerId: "b".repeat(64), modelId: "c".repeat(64),
      effort: "low", billingClass: "subscription", transport: "done", stopReason: "stop", totalMs: 1,
      inputTokens: 1, outputTokens: 1, state: "included" }],
  };
}

function saveFixturePolicy(agentDir: string) {
  const store = new PolicyStore(agentDir);
  const provider = (id: string) => ({
    enabled: true, billing: "subscription" as const, coverage: "capped-plan" as const, hardCapConfirmed: true,
    originHash: modelOrigin(`https://${id}.invalid`)!.originHash,
    budget: { period: "day" as const, maxRequests: 10, reserveUsd: 0, reserveFor: [] },
  });
  store.save(store.read(), policySchema.parse({ version: 1, routing: { switchMargin: .01, holdCalls: 0 },
    providers: { [A]: provider(A), [B]: provider(B) },
    models: { [`${A}/shared`]: { enabled: true, tier: 2, speed: .95 }, [`${B}/shared`]: { enabled: true, tier: 3, speed: .1 } },
  }));
}

function counts(agentDir: string) {
  const path = historyPath(agentDir);
  if (!existsSync(path)) return undefined;
  const db = new Database(path);
  try {
    const count = (table: string) => db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM ${table}`).get()!.count;
    const main = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM attempts WHERE purpose = 'main'").get()!.count;
    return { tasks: count("tasks"), calls: count("calls"), attempts: count("attempts"), signals: count("signals"), main };
  } finally { db.close(); }
}

function rows<T>(agentDir: string, sql: string): T[] {
  const db = new Database(historyPath(agentDir));
  try { return db.query<T, []>(sql).all(); } finally { db.close(); }
}

test("store persists opaque rows, rotates generation and preserves mode", () => {
  const dir = tempDir("obs-store-");
  const taskId = crypto.randomUUID();
  const callId = crypto.randomUUID();
  try {
    const store = new ObservationStore(dir);
    expect(store.unavailable).toBe(false);
    expect(store.state()).toEqual({ mode: "on", generation: 1 });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "history.sqlite")).mode & 0o777).toBe(0o600);
    expect(store.noticeVersion()).toBe(0);
    store.markNoticeShown();
    expect(store.noticeVersion()).toBe(1);
    const candidate = build(8).list[0]!;
    const firstIdentity = store.identity(candidate);
    expect(firstIdentity.provider).toMatch(/^[a-f0-9]{64}$/);
    expect(firstIdentity.model).toMatch(/^[a-f0-9]{64}$/);
    expect(store.append(sampleBatch(taskId, callId), 1)).toBe(true);
    expect(store.append(sampleBatch(taskId, callId), 1)).toBe(true);
    expect(store.summary()).toEqual({ attempts: 1, deliveries: 1, errors: 0, costKnown: 1 });
    store.setMode("observe");
    expect(store.state()).toEqual({ mode: "observe", generation: 2 });
    expect(store.append(sampleBatch(taskId, callId, Date.UTC(2026, 0, 5), 2), 1)).toBe(false);
    store.setMode("off");
    expect(store.state()).toEqual({ mode: "off", generation: 3 });
    expect(store.append(sampleBatch(taskId, callId, Date.UTC(2026, 0, 5), 2), 3)).toBe(false);
    store.close();
    const before = new Database(join(dir, "history.sqlite"));
    try {
      expect(before.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM tasks").get()!.count).toBe(1);
      expect(before.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM attempts").get()!.count).toBe(1);
    } finally { before.close(); }
    const reopened = new ObservationStore(dir);
    expect(reopened.state()).toEqual({ mode: "off", generation: 3 });
    expect(reopened.summary().attempts).toBe(1);
    reopened.clear();
    expect(reopened.state()).toEqual({ mode: "off", generation: 4 });
    const nextIdentity = reopened.identity(candidate);
    expect(nextIdentity.model).not.toBe(firstIdentity.model);
    expect(reopened.summary().attempts).toBe(0);
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("two processes writing the same keys never duplicate rows", async () => {
  const dir = tempDir("obs-proc-");
  const taskId = crypto.randomUUID();
  const callId = crypto.randomUUID();
  try {
    const init = new ObservationStore(dir);
    init.close();
    const script = `
      import { ObservationStore } from ${JSON.stringify(join(root, "src/runtime/observations.ts"))};
      const dir = process.env.OBS_DIR;
      const taskId = process.env.OBS_TASK;
      const callId = process.env.OBS_CALL;
      try {
        const store = new ObservationStore(dir);
        if (store.unavailable) process.exit(4);
        const now = Date.now();
        let ok = false;
        for (let attempt = 0; attempt < 200000 && !ok; attempt++) {
          ok = store.append({
            task: { taskId, startedAt: now, lastActivityAt: now, rootKind: "edit", complexity: 1, status: "open" },
            calls: [{ callId, taskId, sequence: 1, phase: "intake", effectiveKind: "edit", floor: 1, profile: "auto",
              pin: false, source: "local", totalMs: 1 }],
            attempts: [{ callId, ordinal: 1, purpose: "main", providerId: "b".repeat(64), modelId: "c".repeat(64),
              effort: "low", billingClass: "subscription", transport: "done", state: "included" }],
          }, 1);
        }
        const failed = store.failed;
        store.close();
        process.exit(ok ? 0 : failed ? 2 : 6);
      } catch (error) {
        console.error(String(error));
        process.exit(3);
      }
    `;
    const children = [0, 1].map(() => Bun.spawn([process.execPath, "-e", script], { cwd: root,
      env: { ...process.env, OBS_DIR: dir, OBS_TASK: taskId, OBS_CALL: callId }, stdout: "ignore", stderr: "ignore" }));
    const exits = await Promise.all(children.map(child => child.exited));
    expect(exits.every(code => code === 0 || code === 2)).toBe(true);
    expect(exits.filter(code => code === 0).length).toBeGreaterThanOrEqual(1);
    const db = new Database(join(dir, "history.sqlite"));
    try {
      expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM tasks").get()!.count).toBe(1);
      expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM calls").get()!.count).toBe(1);
      expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM attempts").get()!.count).toBe(1);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("concurrent clear wins over an old batch and contention fails closed without corruption", () => {
  const dir = tempDir("obs-clear-");
  const taskId = crypto.randomUUID();
  const callId = crypto.randomUUID();
  try {
    const first = new ObservationStore(dir);
    expect(first.append(sampleBatch(taskId, callId), 1)).toBe(true);
    const second = new ObservationStore(dir);
    second.clear();
    expect(second.state().generation).toBe(2);
    expect(first.append(sampleBatch(taskId, callId, Date.now(), 2), 1)).toBe(false);
    const db = new Database(join(dir, "history.sqlite"));
    try {
      expect(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM tasks").get()!.count).toBe(0);
      db.run("BEGIN IMMEDIATE");
      const busy = first.append(sampleBatch(crypto.randomUUID(), crypto.randomUUID(), Date.now(), 1), 2);
      expect(busy).toBe(false);
      expect(first.failed).toBe(true);
      db.run("ROLLBACK");
    } finally { db.close(); }
    expect(first.append(sampleBatch(crypto.randomUUID(), crypto.randomUUID(), Date.now(), 1), 2)).toBe(true);
    first.close();
    second.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("retention purges complete aged and oversized tasks and marks an oversized current task incomplete", () => {
  const dir = tempDir("obs-purge-");
  try {
    const store = new ObservationStore(dir);
    const now = Date.now();
    const oldTask = crypto.randomUUID();
    const oldCall = crypto.randomUUID();
    expect(store.append(sampleBatch(oldTask, oldCall, now - (OBSERVATION_RETENTION_DAYS + 1) * 86_400_000), 1)).toBe(true);
    store.close();
    const reopened = new ObservationStore(dir);
    expect(reopened.summary().attempts).toBe(0);
    expect(reopened.append(sampleBatch(crypto.randomUUID(), crypto.randomUUID(), now), reopened.state().generation)).toBe(true);
    reopened.close();

    const oldestTask = crypto.randomUUID();
    const oldestCall = crypto.randomUUID();
    const bigTask = crypto.randomUUID();
    const bigCall = crypto.randomUUID();
    const db = new Database(join(dir, "history.sqlite"));
    try {
      db.run("BEGIN");
      const insertTask = db.query("INSERT INTO tasks VALUES (?, ?, ?, 'edit', 1, NULL, 'ended', 'unknown', 1)");
      for (let index = 0; index < 10_001; index++) {
        const id = index === 0 ? oldestTask : crypto.randomUUID();
        insertTask.run(id, now + 1000 + index, now + 1000 + index);
      }
      db.query(`INSERT INTO calls(call_id, task_id, sequence, phase, effective_kind, floor, profile, pin, source,
        observation_complete) VALUES (?, ?, 1, 'intake', 'edit', 1, 'auto', 0, 'local', 1)`).run(oldestCall, oldestTask);
      db.query(`INSERT INTO attempts(call_id, ordinal, purpose, provider_id, model_id, effort, billing_class, transport,
        state, committed, discarded) VALUES (?, 1, 'main', ?, ?, 'low', 'subscription', 'done', 'included', 0, 0)`)
        .run(oldestCall, "b".repeat(64), "c".repeat(64));
      db.run("COMMIT");
    } finally { db.close(); }
    const bounded = new ObservationStore(dir);
    bounded.close();
    const verify = new Database(join(dir, "history.sqlite"));
    try {
      expect(verify.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM tasks").get()!.count).toBe(10_000);
      expect(verify.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM tasks WHERE task_id = ?").get(oldestTask)!.count).toBe(0);
      expect(verify.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM calls WHERE call_id = ?").get(oldestCall)!.count).toBe(0);
      expect(verify.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM attempts").get()!.count).toBe(0);
      verify.query("INSERT INTO tasks VALUES (?, ?, ?, 'edit', 1, NULL, 'open', 'unknown', 1)").run(bigTask, now + 100_000, now + 100_000);
      verify.query(`INSERT INTO calls(call_id, task_id, sequence, phase, effective_kind, floor, profile, pin, source,
        observation_complete) VALUES (?, ?, 1, 'intake', 'edit', 1, 'auto', 0, 'local', 1)`).run(bigCall, bigTask);
      verify.run("BEGIN");
      const insertAttempt = verify.query(`INSERT INTO attempts(call_id, ordinal, purpose, provider_id, model_id, effort,
        billing_class, transport, state, committed, discarded) VALUES (?, ?, 'main', ?, ?, 'low', 'subscription', 'done', 'included', 0, 0)`);
      for (let ordinal = 1; ordinal <= 49_999; ordinal++) insertAttempt.run(bigCall, ordinal, "b".repeat(64), "c".repeat(64));
      verify.run("COMMIT");
    } finally { verify.close(); }
    const oversized = new ObservationStore(dir);
    const firstCall = crypto.randomUUID();
    const firstBatch = sampleBatch(bigTask, firstCall, now);
    firstBatch.calls![0]!.sequence = 2;
    firstBatch.attempts = [
      firstBatch.attempts![0]!,
      { ...firstBatch.attempts![0]!, ordinal: 2 },
    ];
    expect(oversized.append(firstBatch, oversized.state().generation)).toBe(true);
    const secondCall = crypto.randomUUID();
    const secondBatch = sampleBatch(bigTask, secondCall, now);
    secondBatch.calls![0]!.sequence = 3;
    secondBatch.task = { ...secondBatch.task!, observationComplete: true };
    expect(oversized.append(secondBatch, oversized.state().generation)).toBe(true);
    oversized.close();
    const check = new Database(join(dir, "history.sqlite"));
    try {
      const task = check.query<{ observation_complete: number }, [string]>(
        "SELECT observation_complete FROM tasks WHERE task_id = ?").get(bigTask)!;
      expect(task.observation_complete).toBe(0);
      expect(check.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM calls WHERE call_id = ?").get(firstCall)!.count).toBe(0);
      expect(check.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM calls WHERE call_id = ?").get(secondCall)!.count).toBe(0);
      expect(check.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM attempts").get()!.count).toBe(49_999);
    } finally { check.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 15_000);

test("history rejects symlinks, open permissions, future schemas and unwritable storage without repair", () => {
  const base = tempDir("obs-security-");
  try {
    const target = join(base, "target.sqlite");
    const linkDir = join(base, "linked");
    mkdirSync(linkDir, { mode: 0o700 });
    symlinkSync(target, join(linkDir, "history.sqlite"));
    const linked = new ObservationStore(linkDir);
    expect(linked.unavailable).toBe(true);
    expect(existsSync(target)).toBe(false);
    linked.close();

    const hardDir = join(base, "hard");
    mkdirSync(hardDir, { mode: 0o700 });
    const foreign = join(base, "foreign.sqlite");
    writeFileSync(foreign, "");
    chmodSync(foreign, 0o600);
    linkSync(foreign, join(hardDir, "history.sqlite"));
    const hard = new ObservationStore(hardDir);
    expect(hard.unavailable).toBe(true);
    hard.close();

    const futureDir = join(base, "future");
    const future = new ObservationStore(futureDir);
    future.close();
    const raw = new Database(join(futureDir, "history.sqlite"));
    raw.run("PRAGMA user_version = 2");
    raw.close();
    const futureAgain = new ObservationStore(futureDir);
    expect(futureAgain.unavailable).toBe(true);
    expect(futureAgain.append(sampleBatch(crypto.randomUUID(), crypto.randomUUID()), 1)).toBe(false);
    futureAgain.close();
    const check = new Database(join(futureDir, "history.sqlite"));
    expect(check.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(2);
    check.close();

    const auxDir = join(base, "aux");
    const aux = new ObservationStore(auxDir);
    aux.close();
    symlinkSync(join(base, "aux-target"), join(auxDir, "history.sqlite-journal"));
    const auxAgain = new ObservationStore(auxDir);
    expect(auxAgain.unavailable).toBe(true);
    auxAgain.close();

    const openDir = join(base, "open");
    const open = new ObservationStore(openDir);
    open.close();
    chmodSync(join(openDir, "history.sqlite"), 0o644);
    const openAgain = new ObservationStore(openDir);
    expect(openAgain.unavailable).toBe(true);
    openAgain.close();
    expect(statSync(join(openDir, "history.sqlite")).mode & 0o777).toBe(0o644);

    const lockedDir = join(base, "locked");
    mkdirSync(lockedDir, { mode: 0o500 });
    const locked = new ObservationStore(lockedDir);
    expect(locked.unavailable).toBe(true);
    locked.close();
    chmodSync(lockedDir, 0o700);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

async function quotaScenario(mode: "on" | "observe" | "off", agentDir: string) {
  return await sdk("quota", {
    launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`, prompt: "Fix a typo CANARY-PROMPT-7721",
    async beforePrompt(session) {
      saveFixturePolicy(agentDir);
      if (mode !== "on") {
        const store = new ObservationStore(historyDir(agentDir));
        store.setMode(mode);
        store.close();
      }
      await session.prompt("/auto on");
    },
    async afterPrompt(session) {
      await session.prompt("/auto off");
      await session.prompt("Continue manually");
    },
  });
}

function ledgerTotals(agentDir: string) {
  const ledger = new UsageLedger(historyDir(agentDir));
  try { return { [A]: ledger.totals(A, "day"), [B]: ledger.totals(B, "day") }; }
  finally { ledger.close(); }
}

test("production history on, observe and off keep sends, effort and ledger amounts identical", async () => {
  const results: Record<string, Awaited<ReturnType<typeof quotaScenario>>> = {};
  const dirs: Record<string, string> = {};
  try {
    for (const mode of ["on", "observe", "off"] as const) {
      const agentDir = tempDir(`obs-mode-${mode}-`);
      dirs[mode] = agentDir;
      results[mode] = await quotaScenario(mode, agentDir);
    }
    const shape = (result: Awaited<ReturnType<typeof quotaScenario>>, agentDir: string) => ({
      sends: result.trace.filter(entry => entry.event === "send").map(entry => ({
        provider: entry.provider, effort: entry.effort, maxTokens: entry.maxTokens,
      })),
      effects: result.trace.filter(entry => entry.event === "effect"),
      ledger: ledgerTotals(agentDir),
    });
    const on = shape(results.on!, dirs.on!);
    for (const mode of ["observe", "off"] as const) {
      const current = results[mode]!;
      expect(current.trace.filter(entry => entry.event === "send").map(entry => ({
        provider: entry.provider, effort: entry.effort, maxTokens: entry.maxTokens,
      }))).toEqual(on.sends);
      expect(current.trace.filter(entry => entry.event === "effect")).toEqual(on.effects);
      expect(ledgerTotals(dirs[mode]!)).toEqual(on.ledger);
    }
    expect(results.on!.trace.filter(entry => entry.event === "effect")).toHaveLength(1);
    const onCounts = counts(dirs.on!)!;
    expect(onCounts).toMatchObject({ tasks: 1, calls: 2, attempts: 3, main: 3 });
    expect(onCounts.signals).toBeGreaterThan(0);
    expect(counts(dirs.observe!)).toEqual(onCounts);
    expect(counts(dirs.off!)).toMatchObject({ tasks: 0, calls: 0, attempts: 0, main: 0, signals: 0 });

    const tasks = rows<{ status: string; rating: string; observation_complete: number; root_kind: string; preference: string | null }>(dirs.on!,
      "SELECT status, rating, observation_complete, root_kind, preference FROM tasks");
    expect(tasks).toEqual([{ status: "ended", rating: "unknown", observation_complete: 1, root_kind: "edit", preference: null }]);
    const calls = rows<{ sequence: number; base_key: string; effective_key: string; blocked_reason: string | null }>(dirs.on!,
      "SELECT sequence, base_key, effective_key, blocked_reason FROM calls ORDER BY sequence");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.base_key).toBe(calls[0]!.effective_key);
    expect(calls[1]!.base_key).not.toBe(calls[1]!.effective_key);
    const attempts = rows<{ ordinal: number; purpose: string; transport: string; cause: string | null; state: string }>(dirs.on!,
      "SELECT ordinal, purpose, transport, cause, state FROM attempts ORDER BY call_id, ordinal");
    expect(attempts.filter(attempt => attempt.purpose === "judge")).toEqual([]);
    expect(attempts.filter(attempt => attempt.transport === "done")).toHaveLength(2);
    expect(attempts.filter(attempt => attempt.transport === "error")).toHaveLength(1);

    const raw = readFileSync(historyPath(dirs.on!)).toString("latin1");
    for (const canary of ["CANARY-PROMPT-7721", `${A}/shared`, `${B}/shared`, "contract-a", "contract-b",
      results.on!.sessionId, "https://contract-a.invalid"]) {
      expect(raw).not.toContain(canary);
    }
  } finally {
    for (const dir of Object.values(dirs)) rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("first notice appears once, status is visible and clear requires confirmation", async () => {
  const agentDir = tempDir("obs-notice-");
  try {
    const first = await sdk("plain", {
      launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`, prompt: "Fix a typo",
      async beforePrompt(session) { saveFixturePolicy(agentDir); await session.prompt("/auto on"); },
      async afterPrompt(session) {
        await session.prompt("/auto status");
        await session.prompt("Fix another typo");
        await session.prompt("/auto learning");
        await session.prompt("/auto stats");
        await session.prompt("/auto learning clear");
      },
    });
    expect(first.notifications.filter(text => text === OBSERVATION_NOTICE)).toHaveLength(1);
    expect(first.notices.some(text => text.includes(OBSERVATION_NOTICE))).toBe(false);
    expect(first.notifications.join("\n")).toContain("Learning: on · local only · ranking unchanged");
    expect(first.notifications.join("\n")).toContain("Retention:");
    expect(first.notifications.join("\n")).toContain("Attempts:");
    expect(first.notifications.join("\n")).toContain("Local Auto history was not deleted.");
    const before = counts(agentDir)!;
    expect(before.attempts).toBeGreaterThan(0);

    const second = await sdk("plain", {
      launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`, prompt: "Fix a typo",
      async beforePrompt(session) { await session.prompt("/auto on"); },
      async afterPrompt(session) { await session.prompt("/auto learning off"); await session.prompt("/auto status"); },
    });
    expect(second.notifications.filter(text => text === OBSERVATION_NOTICE)).toHaveLength(0);
    expect(second.notifications.join("\n")).toContain("Auto learning: off.");
    expect(second.notifications.join("\n")).toContain("Learning: off");
    const afterOff = counts(agentDir)!;
    const third = await sdk("plain", {
      launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`, prompt: "Fix a typo",
      async beforePrompt(session) { await session.prompt("/auto on"); },
    });
    expect(third.trace.filter(entry => entry.event === "send")).toHaveLength(1);
    expect(counts(agentDir)).toEqual(afterOff);
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
}, 20_000);

test("a concurrent clear from another session discards the late batch without resurrection", async () => {
  const agentDir = tempDir("obs-flight-");
  try {
    const result = await sdk("plain", {
      launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`, prompt: "Fix a typo",
      async beforePrompt(session) { saveFixturePolicy(agentDir); await session.prompt("/auto on"); },
      async onSendA(call) {
        if (call !== 1) return;
        const other = new ObservationStore(historyDir(agentDir));
        other.clear();
        other.close();
      },
    });
    expect(result.trace.filter(entry => entry.event === "send")).toHaveLength(1);
    expect(counts(agentDir)).toMatchObject({ tasks: 0, calls: 0, attempts: 0 });
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
}, 15_000);

test("contention discards the observation with a warning while ledger protection still runs", async () => {
  const agentDir = tempDir("obs-contention-");
  try {
    saveFixturePolicy(agentDir);
    const store = new ObservationStore(historyDir(agentDir));
    store.close();
    const lock = new Database(historyPath(agentDir));
    lock.run("BEGIN IMMEDIATE");
    try {
      const result = await sdk("plain", {
        launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`, prompt: "Fix a typo",
        async beforePrompt(session) { await session.prompt("/auto on"); },
      });
      expect(result.trace.filter(entry => entry.event === "send")).toHaveLength(1);
      expect(result.notifications).toContain(OBSERVATION_WARNING);
      expect(ledgerTotals(agentDir)[A].requests).toBe(1);
    } finally { lock.run("ROLLBACK"); lock.close(); }
    expect(counts(agentDir)).toMatchObject({ tasks: 0, calls: 0, attempts: 0 });
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
}, 15_000);

test("manual, shadow and in-memory sessions never create persistent history", async () => {
  const agentDir = tempDir("obs-offpath-");
  try {
    saveFixturePolicy(agentDir);
    const manual = await sdk("plain", { launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`,
      prompt: "Fix a typo", async afterPrompt(session) { await session.prompt("/auto status"); } });
    expect(manual.trace.filter(entry => entry.event === "send")).toHaveLength(1);
    expect(existsSync(historyPath(agentDir))).toBe(false);
    const shadow = await sdk("plain", { launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`,
      prompt: "Fix a typo", async beforePrompt(session) { await session.prompt("/auto shadow on"); } });
    expect(shadow.trace.filter(entry => entry.event === "send")).toHaveLength(1);
    expect(existsSync(historyPath(agentDir))).toBe(false);
    const ephemeral = await sdk("plain", { launcher: true, productRouter: true, persist: false, agentDir,
      model: `${A}/shared`, prompt: "Fix a typo",
      async beforePrompt(session) { await session.prompt("/auto on"); } });
    expect(ephemeral.trace.filter(entry => entry.event === "send")).toHaveLength(1);
    expect(existsSync(historyPath(agentDir))).toBe(false);
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
}, 15_000);

test("session-only stats and learning commands neither create nor mutate persistent history", async () => {
  const agentDir = tempDir("obs-session-only-");
  try {
    saveFixturePolicy(agentDir);
    const first = await sdk("plain", { launcher: true, productRouter: true, persist: false, agentDir, model: `${A}/shared`,
      prompt: "Fix a typo",
      async beforePrompt(session) { await session.prompt("/auto on"); },
      async afterPrompt(session) {
        await session.prompt("/omp-auto stats");
        await session.prompt("/omp-auto learning clear");
        await session.prompt("/omp-auto learning observe");
      } });
    expect(first.trace.filter(entry => entry.event === "send")).toHaveLength(1);
    expect(existsSync(historyPath(agentDir))).toBe(false);
    const store = new ObservationStore(historyDir(agentDir));
    const now = Date.now();
    expect(store.append(sampleBatch(crypto.randomUUID(), crypto.randomUUID(), now), store.state().generation)).toBe(true);
    const generation = store.state().generation;
    store.close();
    const second = await sdk("plain", { launcher: true, productRouter: true, persist: false, agentDir, model: `${A}/shared`,
      prompt: "Fix a typo",
      async beforePrompt(session) { await session.prompt("/auto on"); },
      async afterPrompt(session) {
        await session.prompt("/omp-auto stats");
        await session.prompt("/omp-auto learning clear");
        await session.prompt("/omp-auto learning observe");
      } });
    expect(second.trace.filter(entry => entry.event === "send")).toHaveLength(1);
    const reopened = new ObservationStore(historyDir(agentDir));
    expect(reopened.summary().attempts).toBe(1);
    expect(reopened.state().generation).toBe(generation);
    reopened.close();
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
}, 20_000);

test("unavailable history warns once and never changes routing or recreates the database", async () => {
  const agentDir = tempDir("obs-unavailable-");
  try {
    saveFixturePolicy(agentDir);
    const store = new ObservationStore(historyDir(agentDir));
    store.close();
    const raw = new Database(historyPath(agentDir));
    raw.run("PRAGMA user_version = 2");
    raw.close();
    const result = await sdk("plain", {
      launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`, prompt: "Fix a typo",
      async beforePrompt(session) { await session.prompt("/auto on"); },
      async afterPrompt(session) { await session.prompt("Fix another typo"); await session.prompt("/auto status"); },
    });
    expect(result.trace.filter(entry => entry.event === "send")).toHaveLength(2);
    expect(result.notifications.filter(text => text === OBSERVATION_WARNING)).toHaveLength(1);
    expect(result.notifications.join("\n")).toContain("Learning: unavailable");
    const check = new Database(historyPath(agentDir));
    try { expect(check.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(2); }
    finally { check.close(); }
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
}, 15_000);

test("quota history groups windows, keeps conservative duplicates and observes only unambiguous spend", () => {
  const dir = tempDir("obs-quota-");
  try {
    const store = new ObservationStore(dir);
    const candidate = build(8).list[0]!;
    const base = Date.UTC(2026, 0, 5);
    const report = (limits: UsageLimit[], fetchedAt = base): UsageReport => ({ provider: "replay", fetchedAt, limits });
    const limit = (id: string, scope: Record<string, unknown>, remainingFraction: number,
      durationMs: number, resetsAt: number, extra: { resetLabel?: string; amount?: Record<string, unknown> } = {}): UsageLimit => ({
      id, label: id, scope: { provider: "replay", ...scope } as UsageLimit["scope"],
      window: { id, label: id, durationMs, resetsAt, ...(extra.resetLabel ? { resetLabel: extra.resetLabel } : {}) },
      amount: { unit: "percent", remainingFraction, ...(extra.amount ?? {}) } as UsageLimit["amount"],
    });
    const windows = normalizeQuota([report([
      limit("five", {}, .6, 5 * 3_600_000, base + 3_600_000, { resetLabel: "tick", amount: { used: 40, limit: 100 } }),
      limit("week", {}, .8, 7 * 86_400_000, base + 3 * 86_400_000),
    ])], base);
    const rows = store.quotaRows(candidate, windows, base);
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.durationMs === 5 * 3_600_000)).toMatchObject({
      unit: "percent", scopeClass: "provider", remainingMin: .6, windowsCurrent: 1, windowsExhausted: 0,
      windowsUnknown: 0, used: 40, limit: 100, resetKind: "incremental", deltaState: "unknown",
    });
    expect(rows.find(row => row.durationMs === 7 * 86_400_000)).toMatchObject({
      used: null, limit: null, resetKind: "unspecified", deltaState: "unknown",
    });

    const accounts = normalizeQuota([report([
      limit("plan", { accountId: "one" }, .8, 3_600_000, base + 3_600_000),
      limit("plan", { accountId: "two" }, .2, 3_600_000, base + 3_600_000),
    ])], base);
    const accountRows = store.quotaRows(candidate, accounts, base);
    expect(accountRows).toHaveLength(1);
    expect(accountRows[0]).toMatchObject({ scopeClass: "account", remainingMin: .2, windowsCurrent: 2,
      used: null, limit: null, deltaState: "unknown" });

    const shared = normalizeQuota([report([
      limit("plan", { sharedGroup: "group", modelId: "m1" }, .7, 3_600_000, base + 3_600_000),
      limit("plan", { sharedGroup: "group", modelId: "m2" }, .2, 3_600_000, base + 3_600_000),
    ])], base);
    const sharedRows = store.quotaRows(candidate, shared, base);
    expect(sharedRows).toHaveLength(1);
    expect(sharedRows[0]).toMatchObject({ scopeClass: "shared", windowsCurrent: 1, remainingMin: .2 });

    const providerWindow = (remaining: number, at: number, extra: Partial<QuotaWindow> = {}): QuotaWindow => ({
      scope: { provider: "replay" }, fetchedAt: at, remaining, resetsAt: base + 3_600_000,
      durationMs: 3_600_000, exhausted: false, unit: "percent", resetKind: "unspecified", ...extra,
    });
    const first = store.quotaRows(candidate, [providerWindow(.8, base)], base);
    expect(first[0]!.deltaState).toBe("unknown");
    expect(store.append({ quota: first }, store.state().generation)).toBe(true);
    const second = store.quotaRows(candidate, [providerWindow(.5, base + 60_000)], base + 60_000);
    expect(second[0]!.deltaState).toBe("known");
    expect(second[0]!.deltaRemaining).toBeCloseTo(.3, 6);
    expect(store.append({ quota: second }, store.state().generation)).toBe(true);
    const replay = store.quotaRows(candidate, [providerWindow(.5, base + 60_000)], base + 60_000);
    expect(store.append({ quota: replay }, store.state().generation)).toBe(true);
    const replayed = new Database(join(dir, "history.sqlite"));
    try {
      const row = replayed.query<{ delta_state: string; delta_remaining: number | null }, [number]>(
        "SELECT delta_state, delta_remaining FROM quota WHERE duration_ms = ? AND scope_class = 'provider' ORDER BY at DESC LIMIT 1")
        .get(3_600_000)!;
      expect(row.delta_state).toBe("known");
      expect(row.delta_remaining).toBeCloseTo(.3, 6);
    } finally { replayed.close(); }
    const duplicate = store.quotaRows(candidate, [providerWindow(.4, base + 60_000)], base + 60_000);
    expect(duplicate[0]!.deltaState).toBe("unknown");
    expect(store.append({ quota: duplicate }, store.state().generation)).toBe(true);
    const stored = new Database(join(dir, "history.sqlite"));
    try {
      const row = stored.query<{ remaining_min: number; delta_state: string; delta_remaining: number | null },
        [number]>("SELECT remaining_min, delta_state, delta_remaining FROM quota WHERE duration_ms = ? AND scope_class = 'provider' ORDER BY at DESC LIMIT 1")
        .get(3_600_000)!;
      expect(row).toEqual({ remaining_min: .4, delta_state: "unknown", delta_remaining: null });
    } finally { stored.close(); }
    expect(store.quotaRows(candidate, [providerWindow(.9, base + 120_000)], base + 120_000)[0]!.deltaState).toBe("unknown");
    expect(store.quotaRows(candidate, [providerWindow(.2, base + 180_000, { resetKind: "incremental" })], base + 180_000)[0]!.deltaState).toBe("unknown");
    const unitChanged = store.quotaRows(candidate, [providerWindow(.3, base + 240_000, { unit: "tokens" })], base + 240_000);
    expect(unitChanged[0]).toMatchObject({ unit: "tokens", deltaState: "unknown" });
    const stale = store.quotaRows(candidate, [providerWindow(.5, base - 600_000)], base + 240_000);
    expect(stale[0]).toMatchObject({ remainingMin: null, windowsUnknown: 1 });
    const oldGeneration = store.state().generation;
    const pending = store.quotaRows(candidate, [providerWindow(.4, base + 360_000)], base + 360_000);
    store.clear();
    expect(store.append({ quota: pending }, oldGeneration)).toBe(false);
    const afterClear = store.quotaRows(candidate, [providerWindow(.3, base + 420_000)], base + 420_000);
    expect(afterClear[0]!.deltaState).toBe("unknown");
    expect(store.append({ quota: afterClear }, store.state().generation)).toBe(true);
    store.close();
    const reloaded = new ObservationStore(dir);
    expect(reloaded.quotaRows(candidate, [providerWindow(.1, base + 300_000)], base + 300_000)[0]!.deltaState).toBe("unknown");
    reloaded.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stats compute paired metrics, fallback ratio and cost per solved task without fabricated certainty", () => {
  const dir = tempDir("obs-stats-");
  try {
    const store = new ObservationStore(dir);
    const now = Date.now();
    const task1 = crypto.randomUUID();
    const task2 = crypto.randomUUID();
    const task3 = crypto.randomUUID();
    const call1 = crypto.randomUUID();
    const call2 = crypto.randomUUID();
    const keyA = "a".repeat(64);
    const keyB = "b".repeat(64);
    const providerId = "c".repeat(64);
    const task = (taskId: string, rating: "solved" | "failed" | "unknown"): ObservationTask => ({
      taskId, startedAt: now, lastActivityAt: now, rootKind: "edit", complexity: 1,
      status: "ended", rating, observationComplete: true,
    });
    const call = (callId: string, taskId: string, effective: string) => ({
      callId, taskId, sequence: 1, phase: "intake" as const, effectiveKind: "edit" as const, floor: 1 as const,
      profile: "auto" as const, pin: false, source: "local" as const, classificationMs: 0, quotaMs: 0,
      selectionMs: 0, totalMs: 10, base: { key: keyA, effort: "low" as const, tier: 2 as const },
      effective: { key: effective, effort: "low" as const, tier: 2 as const }, observationComplete: true,
    });
    const attempt = (callId: string, ordinal: number, transport: "done" | "error", micro: number | null,
      state: "settled" | "uncertain", modelId = keyA) => ({
      callId, ordinal, purpose: "main" as const, providerId, modelId, effort: "low" as const,
      billingClass: "subscription" as const, transport, ...(transport === "error" ? { cause: "quota" as const } : { stopReason: "stop" as const }),
      firstDeltaMs: 100, totalMs: 1100, inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 0,
      expectedMicroUsd: micro ?? 0, ...(micro !== null ? { settledMicroUsd: micro } : {}), state,
      committed: false, discarded: false,
    });
    const generation = store.state().generation;
    expect(store.append({ task: task(task1, "solved"), calls: [call(call1, task1, keyA)],
      attempts: [attempt(call1, 1, "done", 40_000, "settled")],
      signals: [{ callId: call1, kind: "solved", result: "solved", day: Math.floor(now / 86_400_000),
        rating: "solved", at: now, author: call1 }] }, generation)).toBe(true);
    expect(store.append({ task: task(task2, "failed"), calls: [call(call2, task2, keyB)],
      attempts: [attempt(call2, 1, "error", 10_000, "settled"), attempt(call2, 2, "done", 10_000, "settled", keyB)],
      signals: [{ callId: call2, kind: "failed", result: "failed", day: Math.floor(now / 86_400_000),
        rating: "failed", at: now, author: call2 }] }, generation)).toBe(true);
    expect(store.append({ task: task(task3, "unknown") }, generation)).toBe(true);
    store.close();

    const report = computeStats(dir, "30d", id => `model-${id.slice(0, 4)}`, id => `provider-${id.slice(0, 4)}`, now);
    const overview = report.overview.join("\n");
    expect(overview).toContain("Attempts: 3 · Deliveries: 2 · Errors: 1");
    expect(overview).toContain("Cost per solved task: $0.060000");
    expect(overview).toContain("Fallback: 1/2 inferences sent");
    expect(overview).toContain("Routing accuracy: unavailable without paired outcomes");
    expect(overview).toContain("Label coverage: 2/3");
    expect(report.models[0]!.detail).toContain("First delta p50: 100.0 ms");
    expect(report.models[0]!.detail).toContain("Cache ratio: 16.7%");
    expect(report.routing.find(row => row.key === "recovery")!.detail).toContain("Fallback: 1/2 inferences sent");

    const reopen = new ObservationStore(dir);
    expect(reopen.append({ attempts: [attempt(call2, 3, "done", null, "uncertain")] }, reopen.state().generation)).toBe(true);
    reopen.close();
    const uncertain = computeStats(dir, "30d", id => id, id => id, now).overview.join("\n");
    expect(uncertain).toContain("Cost per solved task: unknown");
    expect(uncertain).toContain("known subtotal $0.060000");
    expect(uncertain).toContain("1 unknown charges");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stats count fallback from ordered attempts and exclude unlabeled auxiliary charges", () => {
  const dir = tempDir("obs-stats-extra-");
  try {
    const store = new ObservationStore(dir);
    const now = Date.now();
    const keyA = "a".repeat(64);
    const keyB = "b".repeat(64);
    const providerId = "c".repeat(64);
    const task = (taskId: string, rating: "solved" | "failed" | "unknown", complete = true): ObservationTask => ({
      taskId, startedAt: now, lastActivityAt: now, rootKind: "edit", complexity: 1,
      status: "ended", rating, observationComplete: complete,
    });
    const call = (callId: string, taskId: string, effective: string | null, sequence: number) => ({
      callId, taskId, sequence, phase: "intake" as const, effectiveKind: "edit" as const, floor: 1 as const,
      profile: "auto" as const, pin: false, source: "local" as const, classificationMs: 0, quotaMs: 0,
      selectionMs: 5, totalMs: 10, base: { key: keyA, effort: "low" as const, tier: 2 as const },
      ...(effective ? { effective: { key: effective, effort: "low" as const, tier: 2 as const } } : {}),
      observationComplete: true,
    });
    const attempt = (callId: string, ordinal: number, transport: "done" | "error", micro: number | null,
      purpose: "main" | "judge" = "main", modelId = keyA) => ({
      callId, ordinal, purpose, providerId, modelId, effort: "low" as const, billingClass: "subscription" as const,
      transport, ...(transport === "error" ? { cause: "quota" as const } : { stopReason: "stop" as const }),
      firstDeltaMs: 100, totalMs: 1100, inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 0,
      expectedMicroUsd: micro ?? 0, ...(micro !== null ? { settledMicroUsd: micro } : {}),
      state: micro === null ? "uncertain" as const : "settled" as const, committed: false, discarded: false,
    });
    const generation = store.state().generation;
    const t1 = crypto.randomUUID(), t2 = crypto.randomUUID(), t3 = crypto.randomUUID();
    const c1 = crypto.randomUUID(), c2 = crypto.randomUUID(), c3 = crypto.randomUUID();
    expect(store.append({ task: task(t1, "solved"), calls: [call(c1, t1, keyA, 1)],
      attempts: [attempt(c1, 1, "done", 40_000)] }, generation)).toBe(true);
    expect(store.append({ task: task(t2, "failed"), calls: [call(c2, t2, keyB, 1)],
      attempts: [attempt(c2, 1, "error", 10_000), attempt(c2, 2, "done", 10_000)] }, generation)).toBe(true);
    expect(store.append({ task: task(t3, "unknown"), calls: [call(c3, t3, null, 1)],
      attempts: [attempt(c3, 1, "done", 90_000, "judge")] }, generation)).toBe(true);
    store.close();
    const report = computeStats(dir, "30d", id => id, id => id, now);
    const overview = report.overview.join("\n");
    expect(overview).toContain("Cost per solved task: $0.060000");
    expect(overview).toContain("Fallback: 0/2 inferences sent");
    expect(overview).toContain("Auxiliary judge: 1");
    expect(report.routing.find(row => row.key === "latency")!.detail).toContain("Ranking latency p50: 5.0 ms");

    const incompleteDir = tempDir("obs-stats-incomplete-");
    try {
      const incomplete = new ObservationStore(incompleteDir);
      const incompleteTask = crypto.randomUUID();
      const incompleteCall = crypto.randomUUID();
      expect(incomplete.append({ task: task(incompleteTask, "solved", false),
        calls: [call(incompleteCall, incompleteTask, keyA, 1)],
        attempts: [attempt(incompleteCall, 1, "done", 40_000)] }, incomplete.state().generation)).toBe(true);
      incomplete.close();
      const incompleteReport = computeStats(incompleteDir, "30d", id => id, id => id, now).overview.join("\n");
      expect(incompleteReport).toContain("Cost per solved task: unknown");
      expect(incompleteReport).toContain("incomplete observations");
    } finally { rmSync(incompleteDir, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const scenario of ["partial", "quota"] as const) {
  test(`history records a bounded attempt sequence for ${scenario} without a third send`, async () => {
    const agentDir = tempDir(`obs-${scenario}-`);
    try {
      const result = await sdk(scenario === "quota" ? "quota" : "partial", {
        launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`, prompt: "Fix a typo",
        async beforePrompt(session) {
          saveFixturePolicy(agentDir);
          if (scenario === "quota") {
            const store = new PolicyStore(agentDir);
            const snapshot = store.read();
            store.save(snapshot, { ...snapshot.policy, models: { ...snapshot.policy.models, [`${B}/shared`]: { enabled: false } } });
          }
          await session.prompt("/auto on");
        },
      });
      const sends = result.trace.filter(entry => entry.event === "send");
      expect(sends.map(entry => entry.provider)).toEqual([A, A]);
      expect(result.trace.filter(entry => entry.event === "effect")).toHaveLength(1);
      expect(counts(agentDir)).toMatchObject({ tasks: 1, calls: 2, attempts: 2, main: 2 });
    } finally { rmSync(agentDir, { recursive: true, force: true }); }
  }, 15_000);
}
