import type { UsageAmount, UsageReport, UsageScope } from "@oh-my-pi/pi-ai/usage";

const DAY = 86_400_000;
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
  /** Resolved window identity from the report, kept in memory for aggregation. */
  windowId?: string | number;
  /** Reading is ambiguous (contradictory or simultaneous disagreement); keep admission, no delta. */
  conflicting?: boolean;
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
      const amountReading = limit.amount ? amountOf(limit.amount) : undefined;
      const exhaustedStatus = limit.status === "exhausted";
      // A provider can report exhausted while still exposing positive
      // counters. Keep the conservative zero balance, but suppress the
      // contradictory counters and mark the reading ambiguous.
      const contradictoryExhausted = exhaustedStatus && amountReading?.remaining !== undefined &&
        amountReading.remaining > 0;
      const measured = exhaustedStatus ? { ...(amountReading ?? {}), remaining: 0 } : amountReading;
      // Keep unverifiable windows in scope. An undated sample cannot
      // supersede a dated exhaustion or be superseded by a positive balance.
      const reading = dated && validWindow && (limit.status !== "unknown" || measured?.remaining === 0) ? measured : undefined;
      const remaining = reading?.remaining;
      const resetKind: QuotaWindow["resetKind"] = typeof limit.window?.resetLabel === "string" && limit.window.resetLabel.trim().length > 0
        ? "incremental" : "unspecified";
      const rawWindowId = scope.windowId ?? limit.window?.id ?? durationMs ?? limit.id;
      const windowId = rawWindowId;
      // Preserve the original type in the key and in the returned window so a
      // numeric duration cannot collide with an explicit string window id.
      const key = JSON.stringify([scope.provider, scope.orgId, scope.projectId,
        scope.accountId, scope.modelId, scope.tier, scope.sharedGroup, rawWindowId, limit.amount?.unit, dated]);
      const readings = remaining === undefined ? unknown : groups;
      const previous = readings.get(key);
      const fetchedAt = dated ? report.fetchedAt : now;
      const resetsAtValue = validWindow ? resetsAt : undefined;
      const durationValue = validWindow ? durationMs : undefined;
      const incoming = {
        scope, fetchedAt, remaining, exhausted: remaining === 0,
        resetsAt: resetsAtValue, durationMs: durationValue,
        ...(typeof limit.amount?.unit === "string" ? { unit: limit.amount.unit } : {}),
        resetKind: previous && previous.fetchedAt === fetchedAt && previous.resetKind === "incremental" ? "incremental" : resetKind,
        ...(!contradictoryExhausted && reading?.used !== undefined ? { used: reading.used } : {}),
        ...(!contradictoryExhausted && reading?.limit !== undefined ? { limit: reading.limit } : {}),
        windowId,
        ...(contradictoryExhausted ? { conflicting: true } : {}),
      };
      if (previous && previous.fetchedAt > fetchedAt) continue;
      if (previous && previous.fetchedAt === fetchedAt) {
        const conflict = previous.conflicting === true || incoming.conflicting === true ||
          previous.exhausted !== incoming.exhausted || previous.resetKind !== resetKind ||
          previous.remaining !== remaining || previous.used !== incoming.used || previous.limit !== incoming.limit ||
          previous.resetsAt !== incoming.resetsAt || previous.durationMs !== incoming.durationMs;
        if (conflict) {
          // Keep the more conservative balance, but mark the simultaneous
          // readings ambiguous so historical deltas cannot use them.
          const keepPrevious = remaining === undefined || (previous.remaining !== undefined && previous.remaining <= remaining);
          const kept = keepPrevious ? previous : incoming;
          readings.set(key, {
            ...kept, conflicting: true,
            resetKind: previous.resetKind === "incremental" || resetKind === "incremental" ? "incremental" : kept.resetKind,
            used: undefined, limit: undefined,
          });
          continue;
        }
        if (resetKind === "incremental" && previous.resetKind !== "incremental") {
          readings.set(key, { ...previous, resetKind: "incremental" });
        }
        continue;
      }
      readings.set(key, incoming);
    }
  }
  // Only a newer valid measurement of this same window can clear uncertainty.
  // Never replace a measured zero with a reading that would allow soft mode.
  for (const [key, missing] of unknown) {
    const known = groups.get(key);
    if (!known) {
      groups.set(key, missing);
      continue;
    }
    if (missing.fetchedAt < known.fetchedAt) continue;
    if (known.exhausted) {
      if (missing.fetchedAt === known.fetchedAt) groups.set(key, { ...known, conflicting: true });
      continue;
    }
    groups.set(key, missing.fetchedAt === known.fetchedAt ? { ...missing, conflicting: true } : missing);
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
    const duration = record.durationMs ?? (record.resetsAt === undefined ? undefined : 30 * DAY);
    const fractionToReset = duration && record.resetsAt !== undefined
      ? Math.max(0.05, Math.min(1, (record.resetsAt - now) / duration)) : 1;
    const pace = Math.max(0, (remaining - threshold) / (1 - threshold)) / fractionToReset;
    const admitted = !strict || remaining > threshold;
    const decision: QuotaDecision = { mode: "confirmed", score: pace / (1 + pace), admitted, remaining, resetsAt: record.resetsAt };
    if (!worst || !admitted || decision.score < worst.score) worst = decision;
  }
  if (strict && (unknown || (accountScoped && !matchedAccount))) return { mode: "unknown", score: 0, admitted: false };
  if (stale) return { mode: "stale", score: Math.min(worst?.score ?? 1, 0.1), admitted: !strict && (worst?.admitted ?? true) };
  return worst ?? { mode: "unknown", score: 0.15, admitted: !strict };
}
