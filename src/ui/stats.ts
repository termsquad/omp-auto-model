import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { modelKey, type Candidate } from "../host/catalog";
import { ObservationStore, OBSERVATION_WARNING } from "../runtime/observations";

type Period = "7d" | "30d" | "90d";
const periodDays: Record<Period, number> = { "7d": 7, "30d": 30, "90d": 90 };
const DAY = 86_400_000;

export interface StatsRow { label: string; detail: string; volume: number; key: string }

export interface StatsReport {
  period: Period;
  from: number;
  actualFrom?: number;
  overview: string[];
  models: StatsRow[];
  providers: StatsRow[];
  tasks: StatsRow[];
  routing: StatsRow[];
}

interface TaskRow {
  task_id: string; started_at: number; last_activity_at: number; root_kind: string; complexity: number;
  preference: string | null; status: string; rating: string; observation_complete: number;
}
interface CallRow {
  call_id: string; task_id: string; sequence: number; phase: string; effective_kind: string; floor: number;
  profile: string; pin: number; source: string; base_key: string | null; base_effort: string | null;
  effective_key: string | null; effective_effort: string | null; blocked_reason: string | null;
  selection_ms: number | null; classification_ms: number | null; quota_ms: number | null; total_ms: number | null;
  observation_complete: number;
}
interface AttemptRow {
  call_id: string; ordinal: number; purpose: string; provider_id: string; model_id: string; effort: string | null;
  billing_class: string; transport: string; cause: string | null; stop_reason: string | null;
  first_delta_ms: number | null; total_ms: number | null; input_tokens: number | null; output_tokens: number | null;
  cache_read_tokens: number | null; cache_write_tokens: number | null; expected_micro_usd: number | null;
  settled_micro_usd: number | null; state: string; committed: number; discarded: number;
}
interface SignalRow { call_id: string; kind: string; result: string; rating: string | null; preference: string | null; at: number }
interface QuotaRow {
  provider_id: string; unit: string; duration_ms: number | null; scope_class: string; at: number;
  remaining_min: number | null; windows_current: number; windows_exhausted: number; windows_unknown: number;
  used: number | null; limit_value: number | null; reset_at: number | null; reset_kind: string | null;
  delta_state: string; delta_remaining: number | null;
}

function nearest(values: number[], fraction: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(fraction * sorted.length) - 1]!;
}
function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
export function statsNameMaps(store: ObservationStore, candidates: readonly Candidate[]): {
  model: (id: string) => string;
  provider: (id: string) => string;
} {
  const models = new Map<string, string>();
  const providers = new Map<string, string>();
  for (const candidate of candidates) {
    const ids = store.identity(candidate);
    models.set(ids.model, modelKey(candidate.model));
    providers.set(ids.provider, candidate.model.provider);
    providers.set(store.quotaProvider(candidate), candidate.model.provider);
  }
  return {
    model: id => models.get(id) ?? `Former model ${id.slice(0, 8)}`,
    provider: id => providers.get(id) ?? `Former provider ${id.slice(0, 8)}`,
  };
}
function ms(value: number | null): string { return value === null ? "unknown" : `${value.toFixed(1)} ms`; }
function pct(value: number | null): string { return value === null ? "unknown" : `${(value * 100).toFixed(1)}%`; }
interface AttemptCounts {
  errors: number; cancellations: number;
  auxiliaryDone: number; auxiliaryFailed: number; auxiliaryCancelled: number;
}
function attemptCounts(rows: readonly AttemptRow[]): AttemptCounts {
  let errors = 0, cancellations = 0, auxiliaryDone = 0, auxiliaryFailed = 0, auxiliaryCancelled = 0;
  for (const row of rows) {
    const failed = row.transport !== "done" && row.transport !== "abort";
    const cancelled = row.transport === "abort";
    if (failed) errors++;
    if (cancelled) cancellations++;
    if (row.purpose !== "main") {
      if (row.transport === "done") auxiliaryDone++;
      else if (cancelled) auxiliaryCancelled++;
      else auxiliaryFailed++;
    }
  }
  return { errors, cancellations, auxiliaryDone, auxiliaryFailed, auxiliaryCancelled };
}
function tokenCounter(rows: readonly AttemptRow[], field: "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens"): string {
  let known = 0;
  let total = 0;
  for (const row of rows) {
    const value = row[field];
    if (value === null) continue;
    known++;
    total += value;
  }
  if (!known) return `unknown (0/${rows.length} attempts known)`;
  return known === rows.length ? String(total) : `${total} (${known}/${rows.length} attempts known)`;
}
const checkEvidenceKinds: Record<string, true> = {
  check_pass: true, check_fail: true, first_check_failed: true, repair: true, clean: true,
};
interface ObjectiveEvidence { complete: boolean; hasEvidence: boolean; checks: number; repairs: number; firstFailures: number }
interface ObjectiveSummary {
  checks: number | null; repairs: number | null; firstFailures: number | null;
  evidenceTasks: number; completeTasks: number; totalTasks: number;
}
function objectiveSummary(rows: readonly TaskRow[], byTask: ReadonlyMap<string, ObjectiveEvidence>): ObjectiveSummary {
  const entries = rows.map(row => byTask.get(row.task_id)).filter((entry): entry is ObjectiveEvidence => entry !== undefined);
  const evidenced = entries.filter(entry => entry.hasEvidence);
  const known = (pick: (entry: ObjectiveEvidence) => number) =>
    evidenced.length ? evidenced.reduce((total, entry) => total + pick(entry), 0) : null;
  return {
    checks: known(entry => entry.checks), repairs: known(entry => entry.repairs),
    firstFailures: known(entry => entry.firstFailures),
    evidenceTasks: evidenced.length, completeTasks: entries.filter(entry => entry.complete).length,
    totalTasks: rows.length,
  };
}

function emptyReport(period: Period, from: number): StatsReport {
  return { period, from, overview: ["No Auto history for this period."], models: [], providers: [], tasks: [], routing: [] };
}

export function computeStats(directory: string, period: Period, modelName: (id: string) => string = id => `Former model ${id.slice(0, 8)}`,
  providerName: (id: string) => string = id => `Former provider ${id.slice(0, 8)}`, now = Date.now()): StatsReport {
  const from = now - periodDays[period] * DAY;
  const path = join(directory, "history.sqlite");
  if (!existsSync(path)) return emptyReport(period, from);
  const db = new Database(path, { readonly: true });
  try {
    let tasks: TaskRow[];
    let calls: CallRow[];
    let attempts: AttemptRow[];
    let signals: SignalRow[];
    let quota: QuotaRow[];
    db.run("BEGIN");
    try {
      tasks = db.query<TaskRow, [number, number]>("SELECT * FROM tasks WHERE last_activity_at >= ? OR started_at >= ?").all(from, from);
      calls = db.query<CallRow, [number, number]>(`SELECT * FROM calls WHERE task_id IN
        (SELECT task_id FROM tasks WHERE last_activity_at >= ? OR started_at >= ?)`).all(from, from);
      attempts = db.query<AttemptRow, [number, number]>(`SELECT * FROM attempts WHERE call_id IN
        (SELECT call_id FROM calls WHERE task_id IN (SELECT task_id FROM tasks WHERE last_activity_at >= ? OR started_at >= ?))`)
        .all(from, from);
      signals = db.query<SignalRow, [number, number]>(`SELECT call_id, kind, result, rating, preference, at FROM signals
        WHERE call_id IN (SELECT call_id FROM calls WHERE task_id IN
        (SELECT task_id FROM tasks WHERE last_activity_at >= ? OR started_at >= ?))`).all(from, from);
      quota = db.query<QuotaRow, [number]>("SELECT * FROM quota WHERE at >= ? ORDER BY at, provider_id, unit").all(from);
      db.run("COMMIT");
    } catch (error) {
      try { db.run("ROLLBACK"); } catch { /* The read transaction is already closed. */ }
      throw error;
    }
    if (!tasks.length && !quota.length) return emptyReport(period, from);
    const oldest = Math.min(...[...tasks.map(task => task.started_at), ...quota.map(row => row.at)]);
    const actualFrom = Number.isFinite(oldest) && oldest > from + 60_000 ? oldest : undefined;
    const callById = new Map(calls.map(call => [call.call_id, call]));
    const callsByTask = new Map<string, CallRow[]>();
    for (const call of calls) {
      const list = callsByTask.get(call.task_id);
      if (list) list.push(call); else callsByTask.set(call.task_id, [call]);
    }

    const groups = new Map<string, AttemptRow[]>();
    for (const attempt of attempts) {
      const call = callById.get(attempt.call_id);
      const key = JSON.stringify([attempt.model_id, attempt.effort ?? "unknown", attempt.provider_id,
        call?.effective_kind ?? "unknown", call?.phase ?? "unknown"]);
      const list = groups.get(key);
      if (list) list.push(attempt); else groups.set(key, [attempt]);
    }
    const models: StatsRow[] = [];
    for (const rows of groups.values()) {
      const first = rows[0]!;
      const call = callById.get(first.call_id)!;
      const successful = rows.filter(row => row.transport === "done");
      const firstDeltas = successful.map(row => row.first_delta_ms).filter((value): value is number => value !== null && value > 0);
      const totals = successful.map(row => row.total_ms).filter((value): value is number => value !== null && value > 0);
      const tps = successful.flatMap(row => row.first_delta_ms !== null && row.total_ms !== null && row.total_ms > row.first_delta_ms &&
        row.output_tokens !== null && row.output_tokens > 1 ? [(row.output_tokens - 1) * 1000 / (row.total_ms - row.first_delta_ms)] : []);
      const medianTps = median(tps);
      const cacheRows = rows.filter(row => row.input_tokens !== null && row.cache_read_tokens !== null &&
        row.cache_write_tokens !== null);
      const cacheDenominator = cacheRows.reduce((total, row) => total + row.input_tokens! + row.cache_read_tokens! + row.cache_write_tokens!, 0);
      const cacheRatio = cacheDenominator > 0
        ? cacheRows.reduce((total, row) => total + row.cache_read_tokens!, 0) / cacheDenominator : null;
      const cacheText = cacheRatio === null
        ? `unknown (${cacheRows.length}/${rows.length} attempts complete)`
        : `${(cacheRatio * 100).toFixed(1)}% (${cacheRows.length}/${rows.length} attempts complete)`;
      const deliveries = new Set(rows.filter(row => row.purpose === "main" && row.transport === "done" &&
        callById.get(row.call_id)?.effective_key !== null).map(row => row.call_id)).size;
      const counts = attemptCounts(rows);
      const label = `${modelName(first.model_id)} · ${first.effort ?? "unknown"} · ${providerName(first.provider_id)} · ${call.effective_kind} · ${call.phase}`;
      const detail = [
        label,
        `Sent attempts: ${rows.length} · Deliveries: ${deliveries} · Errors: ${counts.errors} · Cancellations: ${counts.cancellations}`,
        `Auxiliary judge: ${counts.auxiliaryDone} delivered · ${counts.auxiliaryFailed} failed · ${counts.auxiliaryCancelled} cancelled`,
        `First delta p50: ${ms(nearest(firstDeltas, .5))} · p95: ${ms(nearest(firstDeltas, .95))}`,
        `Total duration p50: ${ms(nearest(totals, .5))} · p95: ${ms(nearest(totals, .95))}`,
        `Median tokens/s: ${medianTps === null ? "unknown" : medianTps.toFixed(1)}`,
        `Tokens: input ${tokenCounter(rows, "input_tokens")} · output ${tokenCounter(rows, "output_tokens")} · cacheRead ${tokenCounter(rows, "cache_read_tokens")} · cacheWrite ${tokenCounter(rows, "cache_write_tokens")}`,
        `Cache ratio: ${cacheText}`,
      ].join("\n");
      models.push({ label, detail, volume: rows.length, key: label });
    }
    models.sort((a, b) => b.volume - a.volume || a.key.localeCompare(b.key));

    const providerRows = new Map<string, AttemptRow[]>();
    for (const attempt of attempts) {
      const list = providerRows.get(attempt.provider_id);
      if (list) list.push(attempt); else providerRows.set(attempt.provider_id, [attempt]);
    }
    const providers: StatsRow[] = [];
    for (const [providerId, rows] of providerRows) {
      const deliveries = new Set(rows.filter(row => row.purpose === "main" && row.transport === "done" &&
        callById.get(row.call_id)?.effective_key !== null).map(row => row.call_id)).size;
      const counts = attemptCounts(rows);
      const label = providerName(providerId);
      const detail = [
        label,
        "Auto-attributable attempts (separate from provider-wide usage change)",
        `Sent attempts: ${rows.length} · Deliveries: ${deliveries} · Errors: ${counts.errors} · Cancellations: ${counts.cancellations}`,
        `Auxiliary judge: ${counts.auxiliaryDone} delivered · ${counts.auxiliaryFailed} failed · ${counts.auxiliaryCancelled} cancelled`,
      ].join("\n");
      providers.push({ label, detail, volume: rows.length, key: label });
    }
    const quotaGroups = new Map<string, QuotaRow[]>();
    for (const row of quota) {
      const key = JSON.stringify([row.provider_id, row.unit, row.duration_ms, row.scope_class]);
      const list = quotaGroups.get(key);
      if (list) list.push(row); else quotaGroups.set(key, [row]);
    }
    for (const rows of quotaGroups.values()) {
      const latest = rows[rows.length - 1]!;
      const label = `Provider usage change · may include other clients · ${providerName(latest.provider_id)} · ${latest.unit} · ${latest.scope_class} · ${latest.duration_ms === null ? "unknown duration" : `${latest.duration_ms} ms`}`;
      const delta = latest.delta_state === "known" && latest.delta_remaining !== null
        ? `-${(latest.delta_remaining * 100).toFixed(1)}%` : "unknown";
      const detail = [
        label,
        "Provider usage change · may include other clients",
        `Provider: ${providerName(latest.provider_id)} · Unit: ${latest.unit} · Duration: ${latest.duration_ms ?? "unknown"} · Scope: ${latest.scope_class}`,
        `Minimum remaining: ${pct(latest.remaining_min)} · Current windows: ${latest.windows_current} · Exhausted: ${latest.windows_exhausted} · Unknown: ${latest.windows_unknown}`,
        `Used/limit: ${latest.used !== null && latest.limit_value !== null ? `${latest.used}/${latest.limit_value}` : "unknown"}`,
        `Observed change: ${delta} · Reset: ${latest.reset_at === null ? "unknown" : new Date(latest.reset_at).toISOString()} · ${latest.reset_kind ?? "unknown"}`,
      ].join("\n");
      providers.push({ label, detail, volume: rows.length, key: label });
    }
    providers.sort((a, b) => b.volume - a.volume || a.key.localeCompare(b.key));

    const signalsByCall = new Map<string, SignalRow[]>();
    for (const signal of signals) {
      const list = signalsByCall.get(signal.call_id);
      if (list) list.push(signal); else signalsByCall.set(signal.call_id, [signal]);
    }
    const objectiveByTask = new Map<string, ObjectiveEvidence>();
    for (const task of tasks) {
      const taskCalls = callsByTask.get(task.task_id) ?? [];
      const complete = task.observation_complete === 1 && taskCalls.every(call => call.observation_complete === 1);
      const relevant = taskCalls.flatMap(call => signalsByCall.get(call.call_id) ?? [])
        .filter(signal => checkEvidenceKinds[signal.kind] === true);
      objectiveByTask.set(task.task_id, {
        complete, hasEvidence: complete && relevant.length > 0,
        checks: relevant.filter(signal => signal.kind === "check_pass" || signal.kind === "check_fail").length,
        repairs: relevant.filter(signal => signal.kind === "repair").length,
        firstFailures: relevant.filter(signal => signal.kind === "first_check_failed").length,
      });
    }
    const taskGroups = new Map<string, TaskRow[]>();
    for (const task of tasks) {
      const list = taskGroups.get(task.root_kind);
      if (list) list.push(task); else taskGroups.set(task.root_kind, [task]);
    }
    const taskRows: StatsRow[] = [];
    const summarizeTasks = (label: string, rows: TaskRow[]): StatsRow => {
      const ids = new Set(rows.map(row => row.task_id));
      const taskCalls = calls.filter(call => ids.has(call.task_id));
      const favorable = rows.filter(row => row.rating === "solved").length;
      const rated = rows.filter(row => row.rating === "solved" || row.rating === "failed").length;
      const deliveredTasks = new Set(taskCalls.filter(call => call.effective_key !== null).map(call => call.task_id)).size;
      const objective = objectiveSummary(rows, objectiveByTask);
      const detail = [
        label,
        `Tasks: ${rows.length} · With delivered inference: ${deliveredTasks}/${rows.length}`,
        `Checks: ${objective.checks ?? "unknown"} · Repairs: ${objective.repairs ?? "unknown"} · First check failures: ${objective.firstFailures ?? "unknown"}`,
        `Objective evidence: ${objective.evidenceTasks}/${objective.totalTasks} tasks with check signals · ${objective.completeTasks}/${objective.totalTasks} complete observations`,
        `Favorable ratings: ${favorable} · Rated: ${rated}/${rows.length} · Label coverage: ${rows.length ? `${rated}/${rows.length}` : "0/0"}`,
      ].join("\n");
      return { label, detail, volume: rows.length, key: label };
    };
    for (const [kind, rows] of taskGroups) taskRows.push(summarizeTasks(`Tasks · ${kind}`, rows));
    taskRows.sort((a, b) => b.volume - a.volume || a.key.localeCompare(b.key));

    const labeledTasks = tasks.filter(task => task.rating === "solved" || task.rating === "failed");
    const labeledIds = new Set(labeledTasks.map(task => task.task_id));
    const labeledCallIds = new Set(calls.filter(call => labeledIds.has(call.task_id)).map(call => call.call_id));
    const labeledAttempts = attempts.filter(attempt => labeledCallIds.has(attempt.call_id));
    let knownMicro = 0;
    let unknownCharges = 0;
    for (const attempt of labeledAttempts) {
      if (attempt.state === "settled" && attempt.settled_micro_usd !== null) knownMicro += attempt.settled_micro_usd;
      else if (attempt.state === "included" || attempt.state === "local") { /* known zero marginal spend */ }
      else unknownCharges++;
    }
    const solved = labeledTasks.filter(task => task.rating === "solved").length;
    const failed = labeledTasks.filter(task => task.rating === "failed").length;
    const knownUsd = (knownMicro / 1_000_000).toFixed(6);
    const incompleteCohort = labeledTasks.some(task => task.observation_complete === 0) ||
      calls.some(call => labeledIds.has(call.task_id) && call.observation_complete === 0);
    const costLine = !labeledTasks.length ? "Cost per solved task: unknown (no labeled tasks)"
      : unknownCharges > 0 || solved === 0 || incompleteCohort
        ? `Cost per solved task: unknown · known subtotal $${knownUsd} · ${unknownCharges} unknown charges${incompleteCohort ? " · incomplete observations" : ""} · ${solved} solved · ${failed} failed · labeled coverage ${labeledTasks.length}/${tasks.length}`
        : `Cost per solved task: $${(knownMicro / 1_000_000 / solved).toFixed(6)} · ${solved} solved · ${failed} failed · labeled coverage ${labeledTasks.length}/${tasks.length} · source: local ledger and observations`;

    const mainAttemptsByCall = new Map<string, AttemptRow[]>();
    for (const attempt of attempts) {
      if (attempt.purpose !== "main") continue;
      const list = mainAttemptsByCall.get(attempt.call_id);
      if (list) list.push(attempt); else mainAttemptsByCall.set(attempt.call_id, [attempt]);
    }
    const sentCalls = calls.filter(call => mainAttemptsByCall.has(call.call_id));
    const blockedCalls = calls.filter(call => !mainAttemptsByCall.has(call.call_id));
    const fallbackCalls = sentCalls.filter(call => {
      const ordered = [...mainAttemptsByCall.get(call.call_id)!].sort((a, b) => a.ordinal - b.ordinal);
      return ordered.some((attempt, index) => index > 0 && ordered[index - 1]!.transport !== "done" &&
        attempt.model_id !== ordered[index - 1]!.model_id);
    });
    const possibleTransitions = [...callsByTask.values()].reduce((total, rows) => {
      const ordered = [...rows].sort((a, b) => a.sequence - b.sequence);
      let count = 0;
      for (let index = 1; index < ordered.length; index++) {
        const previous = ordered[index - 1]!;
        const current = ordered[index]!;
        if (previous.effective_key !== null && current.effective_key !== null &&
            current.sequence === previous.sequence + 1) count++;
      }
      return total + count;
    }, 0);
    const selectionSamples = calls.map(call => call.selection_ms).filter((value): value is number => value !== null && Number.isFinite(value) && value >= 0);
    const countSignal = (kind: string) => signals.filter(signal => signal.kind === kind).length;
    const routing: StatsRow[] = [
      { label: "Sent inferences", key: "sent", volume: sentCalls.length,
        detail: `Sent inferences: ${sentCalls.length}\nBlocked inferences: ${blockedCalls.length}` },
      { label: "Blocked inferences", key: "blocked", volume: blockedCalls.length,
        detail: `Blocked inferences: ${blockedCalls.length}\nSent inferences: ${sentCalls.length}` },
      { label: "Recovery and transitions", key: "recovery", volume: fallbackCalls.length,
        detail: [`Fallback: ${fallbackCalls.length}/${sentCalls.length} inferences sent`,
          `Retries: ${countSignal("retry")} · Escalations: ${countSignal("escalation")}/${possibleTransitions} possible sequential adjacent transitions · Switches: ${countSignal("switch")}/${possibleTransitions} possible sequential adjacent transitions`].join("\n") },
      { label: "Ranking latency", key: "latency", volume: selectionSamples.length,
        detail: `Ranking latency p50: ${ms(nearest(selectionSamples, .5))} · p95: ${ms(nearest(selectionSamples, .95))}` },
      { label: "Routing accuracy", key: "accuracy", volume: 0,
        detail: "Routing accuracy: unavailable without paired outcomes\nRecoveries and fallbacks are shown separately." },
    ];

    const totalAttempts = attempts.length;
    const deliveries = calls.filter(call => call.effective_key !== null).length;
    const overallCounts = attemptCounts(attempts);
    const costKnown = attempts.filter(attempt => (attempt.state === "settled" && attempt.settled_micro_usd !== null) ||
      attempt.state === "included" || attempt.state === "local").length;
    const overallObjective = objectiveSummary(tasks, objectiveByTask);
    const overview = [
      `Auto stats · ${period}${actualFrom ? ` · data from ${new Date(actualFrom).toISOString()}` : ""}`,
      `Attempts: ${totalAttempts} · Deliveries: ${deliveries} · Errors: ${overallCounts.errors} · Cancellations: ${overallCounts.cancellations} · Auxiliary judge: ${overallCounts.auxiliaryDone} delivered · ${overallCounts.auxiliaryFailed} failed · ${overallCounts.auxiliaryCancelled} cancelled`,
      `Cost coverage: ${costKnown}/${totalAttempts} attempts with known cost`,
      `Inferences: ${sentCalls.length} sent · ${blockedCalls.length} blocked · Fallback: ${fallbackCalls.length}/${sentCalls.length} inferences sent`,
      `Tasks: ${tasks.length} · Checks: ${overallObjective.checks ?? "unknown"} · Rework: ${overallObjective.repairs ?? "unknown"} · Objective evidence: ${overallObjective.evidenceTasks}/${tasks.length} tasks · Complete observations: ${overallObjective.completeTasks}/${tasks.length} · Label coverage: ${labeledTasks.length}/${tasks.length}`,
      costLine,
      `Provider usage change · may include other clients: ${quotaGroups.size} series · separate from Auto-attributable attempts`,
      "Routing accuracy: unavailable without paired outcomes",
    ];
    return { period, from, ...(actualFrom ? { actualFrom } : {}), overview, models, providers, tasks: taskRows, routing };
  } finally { db.close(); }
}

async function browse(ctx: ExtensionCommandContext, title: string, rows: StatsRow[]): Promise<void> {
  if (!rows.length) { ctx.ui.notify("No Auto history for this period.", "info"); return; }
  let page = 0;
  for (;;) {
    const slice = rows.slice(page * 5, page * 5 + 5);
    const options = slice.map((row, index) => `${index + 1}. ${row.label}`);
    if (page > 0) options.push("Previous");
    if ((page + 1) * 5 < rows.length) options.push("Next");
    options.push("Back");
    const choice = await ctx.ui.select(title, options);
    if (!choice || choice === "Back") return;
    if (choice === "Next") { page++; continue; }
    if (choice === "Previous") { page = Math.max(0, page - 1); continue; }
    const index = Number(choice.slice(0, choice.indexOf(".")));
    const row = slice[index - 1];
    if (!row) continue;
    for (;;) {
      ctx.ui.notify(row.detail, "info");
      const back = await ctx.ui.select(row.label, ["Back"]);
      if (!back || back === "Back") break;
    }
  }
}

export async function showStats(ctx: ExtensionCommandContext, directory: string, operation?: string,
  candidates: readonly Candidate[] = []): Promise<void> {
  const period: Period = operation === "7d" || operation === "90d" ? operation : "30d";
  if (operation !== undefined && operation !== "7d" && operation !== "30d" && operation !== "90d") {
    ctx.ui.notify("Use /omp-auto stats [7d|30d|90d].", "warning");
    return;
  }
  if (ctx.sessionManager.getSessionFile() === undefined) {
    ctx.ui.notify("Auto stats: session only.", "info");
    return;
  }
  const path = join(directory, "history.sqlite");
  if (!existsSync(path)) { ctx.ui.notify("No Auto history for this period.", "info"); return; }
  let store: ObservationStore | undefined;
  try {
    store = new ObservationStore(directory);
    if (store.unavailable) throw new Error("Local history is unavailable.");
    const names = statsNameMaps(store, candidates);
    const report = computeStats(directory, period, names.model, names.provider);
    if (report.overview[0] === "No Auto history for this period.") {
      ctx.ui.notify("No Auto history for this period.", "info");
      return;
    }
    ctx.ui.notify(report.overview.join("\n"), "info");
    if (!ctx.hasUI) return;
    for (;;) {
      const choice = await ctx.ui.select(`Auto stats · ${period}`,
        ["Overview", "Models & effort", "Providers & quota", "Tasks", "Routing", "Back"]);
      if (!choice || choice === "Back") return;
      if (choice === "Overview") { ctx.ui.notify(report.overview.join("\n"), "info"); continue; }
      if (choice === "Models & effort") await browse(ctx, "Models & effort", report.models);
      else if (choice === "Providers & quota") await browse(ctx, "Providers & quota", report.providers);
      else if (choice === "Tasks") await browse(ctx, "Tasks", report.tasks);
      else if (choice === "Routing") await browse(ctx, "Routing", report.routing);
    }
  } catch { ctx.ui.notify(OBSERVATION_WARNING, "warning"); }
  finally { store?.close(); }
}
