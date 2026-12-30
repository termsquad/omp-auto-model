import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "../../bench/fixtures";
import { ObservationStore } from "../../src/runtime/observations";
import { computeStats, statsNameMaps } from "../../src/ui/stats";
import { A, ALIAS, B } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

for (const [scope, allowed, expected] of [
  [undefined, [B], [B]], [[], [B], [B]], [[], [], []],
  [[`${ALIAS}/auto`, `${A}/*`], [B], []], [[`${ALIAS}/auto`, `${A}/*`], [A], [A]],
  [[`${ALIAS}/auto`], [A, B], []],
] as const) {
  test(`SDK scope ${JSON.stringify(scope)} and pool ${JSON.stringify(allowed)}`, async () => {
    const { trace } = await sdk("plain", { scope, allowed: [...allowed] });
    if (scope === undefined || scope.length === 0) {
      expect(trace.find(e => e.event === "scope")?.models?.toSorted()).toEqual([`${A}/shared`, `${B}/shared`, `${ALIAS}/auto`].sort());
    }
    expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual([...expected]);
    expect(trace.filter(e => e.event === "fixture-error")).toEqual([]);
  });
}

test("stats resolve currently authorized model names and mark retired destinations opaquely", () => {
  const dir = mkdtempSync(join(process.env.HOME!, "catalog-stats-"));
  try {
    const store = new ObservationStore(dir);
    const candidate = build(8).list[0]!;
    const ids = store.identity(candidate);
    const now = Date.now();
    const taskId = crypto.randomUUID();
    const callId = crypto.randomUUID();
    expect(store.append({
      task: { taskId, startedAt: now, lastActivityAt: now, rootKind: "edit", complexity: 1, status: "ended", rating: "unknown" },
      calls: [{ callId, taskId, sequence: 1, phase: "intake", effectiveKind: "edit", floor: 1, profile: "auto",
        pin: false, source: "local", totalMs: 1, base: { key: ids.model, effort: "low", tier: 2 },
        effective: { key: ids.model, effort: "low", tier: 2 } }],
      attempts: [{ callId, ordinal: 1, purpose: "main", providerId: ids.provider, modelId: ids.model,
        effort: "low", billingClass: "subscription", transport: "done", stopReason: "stop", totalMs: 1, state: "included" }],
    }, store.state().generation)).toBe(true);
    store.close();
    const names = new ObservationStore(dir);
    try {
      const authorized = statsNameMaps(names, [candidate]);
      const current = computeStats(dir, "30d", authorized.model, authorized.provider, now);
      expect(current.models[0]!.label).toContain(candidate.key);
      expect(current.providers[0]!.label).toContain(candidate.model.provider);
      const retired = statsNameMaps(names, []);
      const retiredReport = computeStats(dir, "30d", retired.model, retired.provider, now);
      expect(retiredReport.models[0]!.label).toContain("Former model");
      expect(retiredReport.providers[0]!.label).toContain("Former provider");
    } finally { names.close(); }
    const retired = computeStats(dir, "30d", undefined, undefined, now);
    expect(retired.models[0]!.label).toContain("Former model");
    expect(retired.providers[0]!.label).toContain("Former provider");
    expect(JSON.stringify(retired)).not.toContain(candidate.key);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
