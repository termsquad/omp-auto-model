import type { UsageAmount, UsageReport, UsageScope } from "@oh-my-pi/pi-ai/usage";

export interface QuotaWindow {
  scope: UsageScope;
  fetchedAt: number;
  remaining?: number;
  resetsAt?: number;
  durationMs?: number;
  exhausted: boolean;
  unit?: UsageAmount["unit"];
  resetKind?: "incremental" | "unspecified";
  used?: number;
  limit?: number;
}
export interface QuotaDecision {
  mode: "confirmed" | "stale" | "unknown" | "exhausted";
  /** In-memory OMP row that supplied the account-specific score, never a bearer. */
  credentialId?: number;
  score: number;
  admitted: boolean;
  remaining?: number;
  resetsAt?: number;
}

const fraction = (value: number | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

function amountOf(amount: UsageAmount): { remaining?: number; used?: number; limit?: number } | undefined {
  const { remainingFraction, usedFraction, limit, remaining, used } = amount;
  if ((remainingFraction !== undefined && !fraction(remainingFraction)) || (usedFraction !== undefined && !fraction(usedFraction))) return;
  if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) return;
  if (remaining !== undefined && (!Number.isFinite(remaining) || remaining < 0 || (limit !== undefined && remaining > limit))) return;
  if (used !== undefined && (!Number.isFinite(used) || used < 0 || (limit !== undefined && used > limit))) return;
  let value: number | undefined;
  for (const candidate of [remainingFraction, usedFraction === undefined ? undefined : 1 - usedFraction,
    remaining !== undefined && limit !== undefined ? remaining / limit : undefined,
    used !== undefined && limit !== undefined ? 1 - used / limit : undefined]) {
    if (candidate === undefined) continue;
    if (value !== undefined && Math.abs(value - candidate) > 0.02) return;
    value = value === undefined ? candidate : Math.min(value, candidate);
  }
  return { ...(value !== undefined ? { remaining: value } : {}),
    ...(used !== undefined ? { used } : {}), ...(limit !== undefined ? { limit } : {}) };
}

export function normalizeQuota(reports: readonly UsageReport[], now: number): QuotaWindow[] {
  const groups = new Map<string, QuotaWindow>();
  const unknown = new Map<string, QuotaWindow>();
  for (const report of reports) {
    const dated = Number.isFinite(report.fetchedAt) && report.fetchedAt >= 0 && report.fetchedAt <= now + 30_000;
    for (const limit of report.limits) {
      const { scope } = limit;
      if (scope.provider !== report.provider) continue;
      const { resetsAt, durationMs } = limit.window ?? {};
      const validWindow = (durationMs === undefined || (Number.isFinite(durationMs) && durationMs > 0)) &&
        (resetsAt === undefined || (Number.isFinite(resetsAt) && resetsAt >= 0));
      const measured = limit.status === "exhausted" ? { remaining: 0 } : limit.amount ? amountOf(limit.amount) : undefined;
      // Keep unverifiable windows in scope. An undated sample cannot
      // supersede a dated exhaustion or be superseded by a positive balance.
      const reading = dated && validWindow && (limit.status !== "unknown" || measured?.remaining === 0) ? measured : undefined;
      const remaining = reading?.remaining;
      const resetKind: QuotaWindow["resetKind"] = typeof limit.window?.resetLabel === "string" && limit.window.resetLabel.trim().length > 0
        ? "incremental" : "unspecified";
      const key = JSON.stringify([scope.provider, scope.orgId, scope.projectId,
        scope.accountId, scope.modelId, scope.tier, scope.sharedGroup,
        scope.windowId ?? limit.window?.id ?? durationMs ?? limit.id, limit.amount?.unit, dated]);
      const readings = remaining === undefined ? unknown : groups;
      const previous = readings.get(key);
      const fetchedAt = dated ? report.fetchedAt : now;
      if (previous && (previous.fetchedAt > fetchedAt || (previous.fetchedAt === fetchedAt &&
          (remaining === undefined || previous.remaining! <= remaining)))) continue;
      readings.set(key, { scope, fetchedAt, remaining, exhausted: remaining === 0,
        resetsAt: validWindow ? resetsAt : undefined, durationMs: validWindow ? durationMs : undefined,
        ...(typeof limit.amount?.unit === "string" ? { unit: limit.amount.unit } : {}),
        resetKind: previous && previous.fetchedAt === fetchedAt && previous.resetKind === "incremental" ? "incremental" : resetKind,
        ...(reading?.used !== undefined ? { used: reading.used } : {}),
        ...(reading?.limit !== undefined ? { limit: reading.limit } : {}) });
    }
  }
  // Only a newer valid measurement of this same window can clear uncertainty.
  // Never replace a measured zero with a reading that would allow soft mode.
  for (const [key, missing] of unknown) {
    const known = groups.get(key);
    if (!known || (!known.exhausted && missing.fetchedAt >= known.fetchedAt)) groups.set(key, missing);
  }
  return [...groups.values()];
}

export function quotaFor(windows: readonly QuotaWindow[], route: { provider: string; modelId: string; accountId?: string },
  now: number, reserve: { reservePct: number; reserveMode: "soft" | "strict" },
): QuotaDecision {
  const threshold = reserve.reservePct / 100;
  const strict = reserve.reserveMode === "strict";
  let worst: QuotaDecision | undefined;
  let stale = false;
  let unknown = false;
  let accountScoped = false;
  let matchedAccount = false;
  for (const record of windows) {
    const s = record.scope;
    if (s.provider !== route.provider || (s.modelId !== undefined && s.modelId !== route.modelId)) continue;
    if (s.accountId !== undefined) {
      accountScoped = true;
      if (s.accountId !== route.accountId) continue;
      matchedAccount = true;
    }
    if (record.exhausted && record.resetsAt !== undefined && record.resetsAt > now) {
      return { mode: "exhausted", score: 0, admitted: false, remaining: 0, resetsAt: record.resetsAt };
    }
    if (!fraction(record.remaining)) { unknown = true; continue; }
    if ((record.resetsAt !== undefined && record.resetsAt <= now) || now - record.fetchedAt > 300_000) { stale = true; continue; }
    const remaining = record.remaining;
    if (remaining === 0) return { mode: "exhausted", score: 0, admitted: false, remaining, resetsAt: record.resetsAt };
    const fractionToReset = record.durationMs && record.resetsAt !== undefined
      ? Math.max(0.05, Math.min(1, (record.resetsAt - now) / record.durationMs)) : 1;
    const pace = Math.max(0, (remaining - threshold) / (1 - threshold)) / fractionToReset;
    const admitted = !strict || remaining > threshold;
    const decision: QuotaDecision = { mode: "confirmed", score: pace / (1 + pace), admitted, remaining, resetsAt: record.resetsAt };
    if (!worst || !admitted || decision.score < worst.score) worst = decision;
  }
  if (strict && (unknown || (accountScoped && !matchedAccount))) return { mode: "unknown", score: 0, admitted: false };
  if (stale) return { mode: "stale", score: Math.min(worst?.score ?? 1, 0.1), admitted: !strict && (worst?.admitted ?? true) };
  return worst ?? { mode: "unknown", score: 0.15, admitted: !strict };
}
