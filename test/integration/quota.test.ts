import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { policySchema } from "../../src/core/policy";
import { normalizeQuota, quotaFor } from "../../src/core/quota";
import { chatCandidate, modelOrigin } from "../../src/host/catalog";
import { QuotaCache } from "../../src/host/quota";
import { UsageLedger } from "../../src/runtime/ledger";
import { PolicyStore } from "../../src/runtime/policy-store";
import { A, B, CALL_ID } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

function report(accountId: string, remainingFraction: number, now: number): UsageReport {
  return { provider: A, fetchedAt: now, limits: [{ id: "plan", label: "Subscription", scope: {
    provider: A, shared: true, accountId, sharedGroup: "plan-window",
  }, window: { id: "plan", label: "Subscription", resetsAt: now + 60_000, durationMs: 120_000 },
  amount: { unit: "percent", remainingFraction } }] };
}

test("a quota shared across models is still bound to the exact credential account", () => {
  const now = Date.UTC(2026, 0, 5);
  const windows = normalizeQuota([report("depleted", 0, now), report("funded", .11, now)], now);
  const reserve = { reserveMode: "strict" as const, reservePct: 10 };
  const check = (accountId?: string) => quotaFor(windows, { provider: A, modelId: "shared", accountId }, now, reserve);
  expect(check("depleted")).toMatchObject({ mode: "exhausted", admitted: false });
  expect(check("funded")).toMatchObject({ mode: "confirmed", admitted: true });
  expect(check()).toMatchObject({ mode: "unknown", admitted: false });
});

test("strict zero requires a current positive balance; soft zero still permits uncertainty", () => {
  const now = Date.UTC(2026, 0, 5);
  const route = { provider: A, modelId: "shared", accountId: "user" };
  const windows = normalizeQuota([report("user", .001, now)], now);
  const strict = { reservePct: 0, reserveMode: "strict" as const };
  expect(quotaFor([], route, now, strict)).toMatchObject({ mode: "unknown", admitted: false });
  expect(quotaFor(windows, route, now, strict)).toMatchObject({ mode: "confirmed", admitted: true });
  expect(quotaFor(windows, route, now + 60_000, strict)).toMatchObject({ mode: "stale", admitted: false });
  expect(quotaFor(normalizeQuota([report("user", 0, now)], now), route, now, strict)).toMatchObject({ mode: "exhausted", admitted: false });
  expect(quotaFor([], route, now, { ...strict, reserveMode: "soft" }).admitted).toBe(true);
});

test("strict quota requires evidence for every applicable window, regardless of report order", () => {
  const now = Date.UTC(2026, 0, 5);
  const route = { provider: A, modelId: "shared", accountId: "user" };
  const valid = report("user", .8, now);
  const weekly = { id: "week", label: "Weekly", scope: { provider: A, shared: true },
    amount: { unit: "percent" as const, remainingFraction: .9 } };
  const check = (reports: UsageReport[], reservePct = 0, reserveMode: "soft" | "strict" = "strict") =>
    quotaFor(normalizeQuota(reports, now), route, now, { reserveMode, reservePct });
  const unknown: UsageReport = { provider: A, fetchedAt: now, limits: [{ ...weekly, status: "unknown" }] };
  for (const invalid of [
    unknown,
    { ...unknown, limits: [{ ...weekly, amount: { unit: "requests" as const } }] },
    { ...unknown, limits: [{ ...weekly, amount: { ...weekly.amount, remainingFraction: NaN } }] },
    { ...unknown, limits: [{ ...weekly, amount: { ...weekly.amount, usedFraction: .8 } }] },
    { ...unknown, limits: [{ ...weekly, window: { id: "week", label: "Weekly", durationMs: -1 } }] },
    { ...unknown, limits: [{ ...weekly, window: { id: "week", label: "Weekly", resetsAt: Infinity } }] },
    { ...unknown, fetchedAt: now + 31_000, limits: [weekly] },
  ]) {
    expect(check([valid, invalid])).toMatchObject({ mode: "unknown", admitted: false });
    expect(check([invalid, valid], 15)).toMatchObject({ mode: "unknown", admitted: false });
    expect(check([valid, invalid], 0, "soft").admitted).toBe(true);
    expect(check([invalid, report("user", 0, now)])).toMatchObject({ mode: "exhausted", admitted: false });
  }
  for (const scope of [{ provider: A, accountId: "other" }, { provider: A, modelId: "other" }]) {
    expect(check([valid, { ...unknown, limits: [{ ...unknown.limits[0]!, scope }] }])).toMatchObject({ mode: "confirmed", admitted: true });
  }
  const known = { ...unknown, limits: [weekly] };
  expect(check([known, unknown])).toMatchObject({ mode: "unknown", admitted: false });
  expect(check([unknown, known])).toMatchObject({ mode: "unknown", admitted: false });
  expect(check([known, { ...unknown, fetchedAt: now + 1 }]).admitted).toBe(false);
  expect(check([unknown, { ...known, fetchedAt: now + 1 }]).admitted).toBe(true);
  const spent = { ...known, limits: [{ ...weekly, status: "exhausted" as const }] };
  for (const reports of [[unknown, spent], [spent, { ...unknown, fetchedAt: now + 1 }]]) {
    expect(check(reports, 0, "soft")).toMatchObject({ mode: "exhausted", admitted: false });
  }
});

for (const mode of ["throws", "empty", "wrong-row", "all-fail", "pin", "new-pin", "revoked", "billing", "exhausted", "unknown"] as const) {
  test(`pre-send credential recovery after a tool: ${mode}`, async () => {
    const lookups: string[] = [];
    const succeeds = mode === "throws" || mode === "empty" || mode === "wrong-row";
    const { trace, messages } = await sdk("continuity", {
      launcher: true, productRouter: true, model: `${A}/shared`, prompt: "Fix a typo",
      async beforePrompt(session) {
        const store = new PolicyStore(session.sessionManager.getCwd());
        const auth = session.modelRegistry.authStorage;
        store.save(store.read(), policySchema.parse({ version: 1, routing: { maxAttempts: 1 },
          providers: { [A]: { enabled: true, originHash: modelOrigin(`https://${A}.invalid`)!.originHash,
            billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true, budget: { period: "day", maxRequests: 2 },
            reserveMode: mode === "unknown" ? "soft" : "strict" } },
          models: { [`${A}/shared`]: { enabled: true, tier: 3 } },
        }));
        auth.keys.removeConfig(A);
        await auth.credentials.set(A, ["primary", "backup"].map(accountId => ({
          type: "oauth" as const, accountId, access: `fixture-${accountId}`, refresh: "fixture-refresh", expires: Date.now() + 600_000,
        })));
        const [primary, backup] = auth.credentials.list(A);
        if (mode === "pin") expect(auth.sessions.pin(A, session.sessionId, primary!.id)).toBe(true);
        auth.usage.providerFor = () => ({}) as NonNullable<ReturnType<typeof auth.usage.providerFor>>;
        auth.usage.reports = async () => {
          const now = Date.now();
          return [report("primary", .9, now), report("backup", mode === "exhausted" ? 0 : mode === "unknown" ? NaN : .6, now)];
        };
        await session.prompt("/auto on");
        const native = auth.keys.getWithCredential.bind(auth.keys);
        auth.keys.getWithCredential = async (provider, id, options) => {
          if (provider !== A) return native(provider, id, options);
          const account = options?.accountIds?.[0] ?? "unspecified";
          lookups.push(account);
          if (lookups.length === 1) return { apiKey: "fixture-primary", credentialId: primary!.id };
          if (account === "primary") {
            if (mode === "empty") return;
            if (mode === "wrong-row") return { apiKey: "fixture-backup", credentialId: backup!.id };
            throw new Error("OAuth refresh unavailable");
          }
          if (mode === "new-pin") auth.sessions.pin(A, session.sessionId, primary!.id);
          if (mode === "revoked") auth.sessions.restrict(A, session.sessionId, []);
          if (mode === "billing") {
            const snapshot = store.read();
            snapshot.policy.providers[A]!.budget = { period: "day", maxRequests: 1, reserveUsd: 0, reserveFor: [] };
            store.save(snapshot, snapshot.policy);
          }
          if (mode === "all-fail") return;
          return { apiKey: "fixture-backup", credentialId: backup!.id };
        };
      },
      async afterPrompt(session) {
        const ledger = new UsageLedger(new PolicyStore(session.sessionManager.getCwd()).directory);
        try { expect(ledger.totals(A, "day")).toMatchObject({ requests: succeeds ? 2 : 1, unresolved: 0 }); }
        finally { ledger.close(); }
      },
    });
    expect(lookups).toEqual(mode === "pin" || mode === "exhausted" || mode === "unknown"
      ? ["primary", "primary"] : ["primary", "primary", "backup"]);
    expect(trace.filter(entry => entry.event === "effect")).toEqual([{ event: "effect", id: CALL_ID }]);
    const sends = trace.filter(entry => entry.event === "send").map(entry => [entry.provider, entry.results]);
    expect(sends).toEqual(succeeds ? [[A, []], [A, [CALL_ID]]] : [[A, []]]);
    expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: succeeds ? "stop" : "aborted" });
  });
}

for (const mode of ["exact", "wrong-account", "better-pace", "pinned", "restricted", "revoked", "mismatch", "offline", "metered"] as const) {
  test(`/auto usage refresh respects destination permissions and ${mode}`, async () => {
    const probes: string[] = [];
    const signed: number[] = [];
    let funded: number, first: number;
    const { trace, notifications } = await sdk("quota-probe", {
      launcher: true, productRouter: true, model: `${A}/shared`, prompt: "Fix a typo",
      async beforePrompt(session) {
        const store = new PolicyStore(session.sessionManager.getCwd());
        const model = session.modelRegistry.find(A, "shared")!;
        const grant = { enabled: true, originHash: modelOrigin(model.baseUrl)!.originHash };
        store.save(store.read(), policySchema.parse({ version: 1, providers: {
          [A]: mode === "metered" ? { ...grant, billing: "metered", coverage: "exact", budget: { period: "day", maxUsd: 1 } } : {
            ...grant, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true,
            reserveMode: "strict", reservePct: 10,
          },
        }, models: { [`${A}/shared`]: { enabled: true, covered: true }, [`${B}/shared`]: { enabled: true } } }));
        const auth = session.modelRegistry.authStorage;
        const account = (accountId: string) => ({ accountId, type: "oauth" as const, access: `fixture-${accountId}`, refresh: "fixture-refresh", expires: Date.now() + 120_000 });
        await auth.credentials.set(A, [account("depleted"), account("funded")]);
        const rows = auth.credentials.list(A);
        funded = rows[1]!.id;
        first = rows[0]!.id;
        const preferred = mode === "exact" ? funded : first;
        // The fixture extension's static key would override OMP's OAuth pin.
        auth.keys.removeConfig(A);
        if (mode === "pinned") expect(auth.sessions.pin(A, session.sessionId, first)).toBe(true);
        if (mode === "restricted") auth.sessions.restrict(A, session.sessionId, ["account:depleted"]);
        const native = auth.keys.getWithCredential.bind(auth.keys);
        auth.keys.getWithCredential = async (target, sessionId, options) => {
          if (target !== A) return native(target, sessionId, options);
          if (mode === "revoked") auth.sessions.restrict(A, session.sessionId, []);
          const credentialId = options?.accountIds?.includes("funded") && mode !== "mismatch" ? funded : preferred;
          signed.push(credentialId);
          return { apiKey: "fixture-only", credentialId };
        };
        // Supply native readiness without registering an adapter for inbound status/polling.
        auth.usage.providerFor = () => ({}) as NonNullable<ReturnType<typeof auth.usage.providerFor>>;
        auth.usage.invalidate = async provider => { probes.push(`invalidate:${provider}`); };
        auth.usage.reports = async options => {
          if (options?.provider !== A) return null;
          probes.push(`reports:${options.provider}:${options.background}`);
          expect(options.baseUrlResolver?.(A)).toBe(model.baseUrl);
          const now = Date.now();
          return [report("depleted", mode === "better-pace" || mode === "pinned" ? .2 : 0, now), report("funded", .85, now)];
        };
        if (mode === "offline") cfgOffline.override(session.settings, true);
        await session.prompt("/auto usage refresh");
        await session.prompt("/auto on");
        if (mode === "metered") expect(session.model?.provider).toBe(A);
        signed.length = 0;
      },
    });
    const sends = trace.filter(entry => entry.event === "send").map(entry => entry.provider);
    const refresh = mode !== "offline" && mode !== "metered";
    expect(probes).toEqual(refresh ? [`invalidate:${A}`, `reports:${A}:false`] : []);
    if (mode === "metered") {
      // The physical control case is unchanged. The metered entry cannot arm Auto.
      expect(sends).toEqual([A]);
    } else if (mode === "pinned") {
      expect(sends).toEqual([A]);
      expect(signed).toEqual([first!]);
    } else if (mode === "exact" || mode === "wrong-account" || mode === "better-pace") {
      expect(sends).toEqual([A]);
      expect(signed).toEqual([funded!]);
    } else {
      expect(sends).toEqual([]);
    }
    if (mode === "offline") expect(notifications.join("\n")).toContain("OMP is offline.");
    if (refresh) expect(notifications.join("\n")).toContain("Quota refreshed.");
    if (mode === "metered") expect(notifications.join("\n")).toContain("Spending limit cannot be verified");
  });
}

test("recovery shares the hard cap, but ordinary calls and judgments cannot spend its reserve", () => {
  const directory = mkdtempSync(join(process.env.HOME!, "recovery-ledger-"));
  const ledger = new UsageLedger(directory);
  const peer = new UsageLedger(directory);
  const now = Date.UTC(2026, 0, 5);
  const budget = { period: "day" as const, maxRequests: 3, reserveRecoveryRequests: 1, reserveUsd: 0, reserveFor: [] };
  const hold = (provider: string, purpose: "classification" | "routing" | "recovery") =>
    (purpose === "routing" ? ledger : peer).reserve({ provider, purpose, budget, now, kind: "debug", classifierPerHour: 10 });
  try {
    expect(hold(A, "classification")).toBeString();
    const lease = hold(A, "routing")!;
    expect(lease).toBeString();
    expect(hold(A, "classification")).toBeUndefined();
    expect(hold(A, "routing")).toBeUndefined();
    expect(hold(A, "recovery")).toBeString();
    expect(hold(A, "recovery")).toBeUndefined();
    ledger.settle(lease, { state: "uncertain" });
    expect(hold(A, "recovery")).toBeUndefined();
    ledger.settle(lease, { state: "released" });
    expect(hold(A, "routing")).toBeString();
    expect(hold(B, "recovery")).toBeString();
    expect(hold(B, "routing")).toBeString();
    expect(hold(B, "routing")).toBeString();
    expect(hold(B, "recovery")).toBeUndefined();
    for (const maxRequests of [undefined, 2]) {
      expect(() => policySchema.parse({ version: 1, providers: { [A]: { billing: "subscription", coverage: "included",
        originHash: "a".repeat(64), budget: { period: "day", maxUsd: 1, maxRequests, reserveRecoveryRequests: 3 } } } })).toThrow();
    }
  } finally { peer.close(); ledger.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("quota windows preserve units, reset kind and coherent used/limit while keeping live duration fallback", () => {
  const now = Date.UTC(2026, 0, 5);
  const report: UsageReport = { provider: A, fetchedAt: now, limits: [{
    id: "five", label: "Five hours", scope: { provider: A }, window: { id: "five", label: "Five hours",
      durationMs: 5 * 3_600_000, resetsAt: now + 2 * 3_600_000, resetLabel: "tick" },
    amount: { unit: "percent", remainingFraction: .6, used: 40, limit: 100 },
  }, {
    id: "week", label: "Week", scope: { provider: A }, window: { id: "week", label: "Week",
      durationMs: 7 * 86_400_000, resetsAt: now + 2 * 86_400_000 },
    amount: { unit: "requests", remainingFraction: .8, usedFraction: .2 },
  }] };
  const windows = normalizeQuota([report], now);
  expect(windows).toHaveLength(2);
  const five = windows.find(window => window.durationMs === 5 * 3_600_000)!;
  expect(five).toMatchObject({ unit: "percent", resetKind: "incremental", used: 40, limit: 100, remaining: .6, windowId: "five" });
  const week = windows.find(window => window.durationMs === 7 * 86_400_000)!;
  expect(week).toMatchObject({ unit: "requests", resetKind: "unspecified", remaining: .8 });
  expect(week.used).toBeUndefined();
  const route = { provider: A, modelId: "shared" };
  const noDuration = quotaFor([{ scope: { provider: A }, fetchedAt: now, remaining: .5,
    resetsAt: now + 10 * 86_400_000, exhausted: false }], route, now, { reservePct: 0, reserveMode: "soft" });
  expect(noDuration.score).toBeCloseTo(.6, 6);
  const incremental = quotaFor([{ scope: { provider: A }, fetchedAt: now, remaining: .5,
    resetsAt: now + 10 * 86_400_000, durationMs: 30 * 86_400_000, resetKind: "incremental", exhausted: false }],
  route, now, { reservePct: 0, reserveMode: "soft" });
  expect(incremental.admitted).toBe(true);

  const collision = normalizeQuota([{ provider: A, fetchedAt: now, limits: [{
    id: "explicit", label: "Explicit", scope: { provider: A, windowId: "3600000" },
    window: { id: "3600000", label: "Explicit", durationMs: 3_600_000, resetsAt: now + 3_600_000 },
    amount: { unit: "percent", remainingFraction: .8 },
  }, {
    id: "duration", label: "Duration", scope: { provider: A },
    window: { label: "Duration", durationMs: 3_600_000, resetsAt: now + 3_600_000 } as unknown as UsageLimit["window"],
    amount: { unit: "percent", remainingFraction: .2 },
  }] }], now);
  expect(collision).toHaveLength(2);
  expect(collision.map(window => window.remaining).sort()).toEqual([.2, .8]);
  expect(collision.find(window => window.remaining === .8)!.windowId).toBe("3600000");
  expect(collision.find(window => window.remaining === .2)!.windowId).toBe(3_600_000);

  const conflict = normalizeQuota([{ provider: A, fetchedAt: now, limits: [{
    id: "a", label: "A", scope: { provider: A, windowId: "same" },
    window: { id: "same", label: "Same", durationMs: 3_600_000, resetsAt: now + 3_600_000 },
    amount: { unit: "percent", remainingFraction: .8, used: 20, limit: 100 },
  }, {
    id: "b", label: "B", scope: { provider: A, windowId: "same" },
    window: { id: "same", label: "Same", durationMs: 3_600_000, resetsAt: now + 3_600_000 },
    amount: { unit: "percent", remainingFraction: .4, used: 60, limit: 100 },
  }] }], now);
  expect(conflict).toHaveLength(1);
  expect(conflict[0]).toMatchObject({ remaining: .4, conflicting: true });
  expect(conflict[0]!.used).toBeUndefined();
  expect(conflict[0]!.limit).toBeUndefined();
});

test("quota normalization marks contradictory exhaustion and equal-timestamp ambiguity", () => {
  const now = Date.UTC(2026, 0, 5);
  const window = { id: "plan", label: "Plan", durationMs: 3_600_000, resetsAt: now + 3_600_000 };
  const base: UsageLimit = {
    id: "plan", label: "Plan", scope: { provider: A }, window,
    amount: { unit: "percent", remainingFraction: .6, used: 40, limit: 100 },
    status: "ok",
  };
  const contradictory = normalizeQuota([{ provider: A, fetchedAt: now, limits: [{ ...base, status: "exhausted" }] }], now);
  expect(contradictory).toHaveLength(1);
  expect(contradictory[0]).toMatchObject({ remaining: 0, exhausted: true, conflicting: true });
  expect(contradictory[0]!.used).toBeUndefined();
  expect(contradictory[0]!.limit).toBeUndefined();
  expect(quotaFor(contradictory, { provider: A, modelId: "shared" }, now,
    { reservePct: 0, reserveMode: "strict" })).toMatchObject({ mode: "exhausted", admitted: false });

  const consistent = normalizeQuota([{ provider: A, fetchedAt: now, limits: [{ ...base,
    amount: { unit: "percent", remainingFraction: 0, used: 100, limit: 100 }, status: "exhausted" }] }], now);
  expect(consistent[0]).toMatchObject({ remaining: 0, exhausted: true, used: 100, limit: 100 });
  expect(consistent[0]!.conflicting).toBeUndefined();

  const known: UsageReport = { provider: A, fetchedAt: now, limits: [base] };
  const missing: UsageReport = { provider: A, fetchedAt: now, limits: [{ ...base,
    amount: { unit: "percent" }, status: "unknown" }] };
  for (const reports of [[known, missing], [missing, known]]) {
    const ambiguous = normalizeQuota(reports, now);
    expect(ambiguous).toHaveLength(1);
    expect(ambiguous[0]).toMatchObject({ remaining: undefined, conflicting: true });
  }
  const zero: UsageReport = { provider: A, fetchedAt: now, limits: [{ ...base,
    amount: { unit: "percent", remainingFraction: 0 }, status: "ok" }] };
  for (const reports of [[zero, missing], [missing, zero]]) {
    expect(normalizeQuota(reports, now)[0]).toMatchObject({ remaining: 0, exhausted: true, conflicting: true });
  }

  const equalA = normalizeQuota([{ provider: A, fetchedAt: now, limits: [
    { ...base, id: "a", label: "A", scope: { provider: A, windowId: "same" }, window: { ...window, id: "same" },
      amount: { unit: "percent", remainingFraction: .8, used: 20, limit: 100 } },
    { ...base, id: "b", label: "B", scope: { provider: A, windowId: "same" }, window: { ...window, id: "same" },
      amount: { unit: "percent", remainingFraction: .8, used: 20, limit: 100 }, status: "exhausted" },
  ] }], now);
  expect(equalA).toHaveLength(1);
  expect(equalA[0]).toMatchObject({ remaining: 0, exhausted: true, conflicting: true });
  expect(equalA[0]!.used).toBeUndefined();
  expect(equalA[0]!.limit).toBeUndefined();
});

test("quota snapshot callback runs once per updated destination and never for cached or offline reads", async () => {
  await sdk("plain", {
    async afterPrompt(session) {
      const auth = session.modelRegistry.authStorage;
      const model = session.modelRegistry.find(A, "shared")!;
      const candidate = chatCandidate(model)!;
      let reports = 0;
      auth.usage.providerFor = () => ({}) as NonNullable<ReturnType<typeof auth.usage.providerFor>>;
      auth.usage.reports = async () => {
        reports++;
        const now = Date.now();
        return [{ provider: A, fetchedAt: now, limits: [{ id: "plan", label: "Plan",
          scope: { provider: A, shared: true }, window: { id: "plan", label: "Plan",
            durationMs: 3_600_000, resetsAt: now + 3_600_000 },
          amount: { unit: "percent", remainingFraction: .7 } }] }];
      };
      const cache = new QuotaCache();
      const snapshots: number[] = [];
      const first = await cache.update(session, [candidate, { ...candidate }], {
        stillAllowed: () => true, onSnapshot: (_candidate, windows) => { snapshots.push(windows.length); },
      });
      expect(first.updated).toBe(1);
      expect(reports).toBe(1);
      expect(snapshots).toEqual([1]);
      const second = await cache.update(session, [candidate], { stillAllowed: () => true,
        onSnapshot: () => { snapshots.push(99); } });
      expect(second.updated).toBe(0);
      expect(snapshots).toEqual([1]);
      const throwing = new QuotaCache();
      const refreshed = await throwing.update(session, [candidate], { refresh: true, stillAllowed: () => true,
        onSnapshot: () => { throw new Error("observer failure"); } });
      expect(refreshed.updated).toBe(1);
      const reserve = policySchema.parse({ version: 1, providers: { [A]: {
        enabled: true, originHash: candidate.coverage.originHash, billing: "subscription", coverage: "included",
      } } }).providers[A]!;
      expect(throwing.rank(session, candidate, reserve, Date.now()).admitted).toBe(true);
      cfgOffline.override(session.settings, true);
      const offline = await cache.update(session, [candidate], { refresh: true, stillAllowed: () => true,
        onSnapshot: () => { snapshots.push(100); } });
      expect(offline.updated).toBe(0);
      expect(snapshots).toEqual([1]);
      cfgOffline.override(session.settings, false);
    },
  });
});

test("reserve categories, stable settlement, and uncertain amounts survive reopening the ledger", () => {
  const directory = mkdtempSync(join(process.env.HOME!, "quota-ledger-"));
  let ledger = new UsageLedger(directory);
  const now = Date.UTC(2026, 0, 5);
  const budget = { period: "day" as const, maxUsd: 40, reserveUsd: 8, reserveFor: ["debug" as const] };
  const hold = (maxUsd: number, kind: "code" | "debug" = "code") => ledger.reserve({ provider: A, budget, kind,
    now, maxUsd, purpose: kind === "debug" ? "classification" : "routing", classifierPerHour: 3 });
  try {
    expect(hold(33)).toBeUndefined();
    const routing = hold(32)!;
    expect(routing).toBeTruthy();
    ledger.settle(routing, { state: "uncertain" });
    ledger.close();
    ledger = new UsageLedger(directory);
    expect(hold(.01)).toBeUndefined();
    expect(hold(8.01, "debug")).toBeUndefined();
    const judgment = hold(8, "debug")!;
    expect(judgment).toBeTruthy();
    expect(hold(.01, "debug")).toBeUndefined();
    ledger.settle(routing, { state: "settled", usd: 20 });
    expect(hold(4)).toBeTruthy();
    ledger.settle(routing, { state: "released" });
    expect(hold(.01)).toBeUndefined();
  } finally { ledger.close(); rmSync(directory, { recursive: true, force: true }); }
});
