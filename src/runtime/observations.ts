import { Database } from "bun:sqlite";
import { constants, closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { getSupportedStandardEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import type { Model } from "@oh-my-pi/pi-ai";
import { routeIdentity } from "../core/history";
import type { CallNeeds, Tier } from "../core/decision";
import type { EffortChoice, Policy, TaskKind } from "../core/policy";
import type { QuotaWindow } from "../core/quota";
import type { Candidate } from "../host/catalog";

export const OBSERVATION_NOTICE = "Auto learns locally from usage metadata. No prompts saved. /omp-auto learning";
export const OBSERVATION_WARNING = "Local history unavailable. Routing uses the standard policy. /omp-auto learning";
export const OBSERVATION_NOTICE_VERSION = 1;
export const OBSERVATION_RETENTION_DAYS = 90;
export const OBSERVATION_MAX_TASKS = 10_000;
export const OBSERVATION_MAX_ATTEMPTS = 50_000;
export const OBSERVATION_MAX_QUOTA = 10_000;
const SCHEMA_VERSION = 2;
const DAY = 86_400_000;

export type ObservationMode = "on" | "observe" | "off";
export type ObservationEffort = EffortChoice | "native";
export type ObservationRating = "solved" | "failed" | "unknown";
export type ObservationStatus = "open" | "ended" | "interrupted";
export type ObservationSource = "local" | "omp" | "judge" | "cached" | "low-confidence";
export type BlockingReason =
  | "authorization" | "quota" | "budget" | "context" | "capability" | "cooldown"
  | "credential" | "provider" | "partial" | "cancel" | "empty" | "loop" | "environment" | "other";
export type BillingClass = "subscription" | "local" | "metered" | "unknown";
export type AttemptTransport = "done" | "error" | "partial" | "abort" | "unknown";
export type AttemptCause = "auth" | "quota" | "billing" | "rate" | "server" | "context" | "cancel" | "other";
export type AttemptStop = "stop" | "length" | "toolUse" | "other";
export type AttemptState = "included" | "local" | "settled" | "uncertain" | "released" | "unknown";
export type ObservationSignalKind =
  | "delivery" | "speed" | "tokens" | "cache" | "invocation_error" | "loop" | "truncated"
  | "check_pass" | "check_fail" | "first_check_failed" | "repair" | "clean"
  | "solved" | "failed" | "prefer" | "avoid" | "preference_speed" | "preference_quality"
  | "retry" | "fallback" | "escalation" | "switch";
export type QuotaScopeClass = "shared" | "model" | "account" | "provider";
export interface ObservationQuota {
  providerId: string;
  unit: string;
  durationMs: number | null;
  scopeClass: QuotaScopeClass;
  at: number;
  remainingMin: number | null;
  windowsCurrent: number;
  windowsExhausted: number;
  windowsUnknown: number;
  used: number | null;
  limit: number | null;
  resetAt: number | null;
  resetKind: "incremental" | "unspecified" | null;
  deltaState: "known" | "unknown";
  deltaRemaining: number | null;
}

export interface ObservationTask {
  taskId: string;
  startedAt: number;
  lastActivityAt: number;
  rootKind: TaskKind;
  complexity: Tier;
  preference?: "speed" | "quality";
  status: ObservationStatus;
  rating?: ObservationRating;
  observationComplete?: boolean;
}

export interface ObservationDecision {
  key: string;
  effort: ObservationEffort;
  tier: Tier;
}

export interface ObservationCall {
  callId: string;
  taskId: string;
  sequence: number;
  phase: CallNeeds["stage"];
  effectiveKind: TaskKind;
  floor: Tier;
  profile: Policy["profile"];
  pin: boolean;
  source: ObservationSource;
  classificationMs?: number;
  quotaMs?: number;
  selectionMs?: number;
  totalMs?: number;
  base?: ObservationDecision;
  effective?: ObservationDecision;
  blockedReason?: BlockingReason;
  contextMargin?: number;
  inputEstimate?: number;
  outputEstimate?: number;
  observationComplete?: boolean;
}

export interface ObservationAttempt {
  callId: string;
  ordinal: number;
  purpose: "main" | "judge";
  providerId: string;
  modelId: string;
  effort?: ObservationEffort;
  billingClass: BillingClass;
  transport: AttemptTransport;
  cause?: AttemptCause;
  stopReason?: AttemptStop;
  firstDeltaMs?: number;
  totalMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  expectedMicroUsd?: number;
  settledMicroUsd?: number;
  state: AttemptState;
  committed?: boolean;
  discarded?: boolean;
}

export interface ObservationSignal {
  callId: string;
  kind: ObservationSignalKind;
  result: string;
  ordinalStart?: number;
  ordinalEnd?: number;
  day: number;
  author?: string;
  preference?: "speed" | "quality";
  rating?: ObservationRating;
  at: number;
}

export interface ObservationBatch {
  task?: ObservationTask;
  calls?: ObservationCall[];
  attempts?: ObservationAttempt[];
  signals?: ObservationSignal[];
  deleteSignals?: { callId: string; kind: ObservationSignalKind }[];
  quota?: ObservationQuota[];
}

interface ControlRow { mode: ObservationMode; generation: number; salt: string; notice_version: number }
interface QuotaBaseline {
  cycleKey: string;
  remaining: number;
  at: number;
  resetAt: number | null;
  resetKind: "incremental" | "unspecified" | null;
  limit: number | null;
}
interface QuotaPending {
  current: QuotaBaseline | null;
  previous: QuotaBaseline | null;
  deltaKnown: boolean;
  deltaRemaining: number | null;
  keepBaseline: boolean;
}
const QUOTA_FRESH_MS = 300_000;

const idPattern = /^[A-Za-z0-9-]{1,128}$/;
const signalKinds = new Set<ObservationSignalKind>([
  "delivery", "speed", "tokens", "cache", "invocation_error", "loop", "truncated",
  "check_pass", "check_fail", "first_check_failed", "repair", "clean",
  "solved", "failed", "prefer", "avoid", "preference_speed", "preference_quality",
  "retry", "fallback", "escalation", "switch",
]);
const phases = new Set<CallNeeds["stage"]>(["intake", "explore", "implement", "recover", "environment", "verify", "finish"]);
const kinds = new Set<TaskKind>(["chat", "edit", "code", "debug", "test", "vision", "architecture", "security"]);
const profiles = new Set<Policy["profile"]>(["auto", "quality", "fast", "economy", "subscription-first", "custom"]);
const sources = new Set<ObservationSource>(["local", "omp", "judge", "cached", "low-confidence"]);
const blocking = new Set<BlockingReason>(["authorization", "quota", "budget", "context", "capability", "cooldown",
  "credential", "provider", "partial", "cancel", "empty", "loop", "environment", "other"]);
const billing = new Set<BillingClass>(["subscription", "local", "metered", "unknown"]);
const transports = new Set<AttemptTransport>(["done", "error", "partial", "abort", "unknown"]);
const causes = new Set<AttemptCause>(["auth", "quota", "billing", "rate", "server", "context", "cancel", "other"]);
const stops = new Set<AttemptStop>(["stop", "length", "toolUse", "other"]);
const states = new Set<AttemptState>(["included", "local", "settled", "uncertain", "released", "unknown"]);
const ratings = new Set<ObservationRating>(["solved", "failed", "unknown"]);
const efforts = new Set<ObservationEffort>(["off", "minimal", "low", "medium", "high", "xhigh", "max", "native"]);
const quotaScopes = new Set<QuotaScopeClass>(["shared", "model", "account", "provider"]);

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const fractionValue = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
const busyError = (error: unknown) => /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(String(error));
const optionalFinite = (value: unknown) => value === undefined || finite(value);
const optionalCount = (value: unknown) => value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
const optionalMicro = (value: unknown) => value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
const safeId = (value: unknown): value is string => typeof value === "string" && idPattern.test(value);
const tierValue = (value: unknown): value is Tier => value === 1 || value === 2 || value === 3 || value === 4;
const decision = (value: ObservationDecision | undefined) => value === undefined ||
  (typeof value.key === "string" && value.key.length <= 128 && efforts.has(value.effort) && tierValue(value.tier));

function validBatch(batch: ObservationBatch): boolean {
  if (batch.task) {
    const task = batch.task;
    if (!safeId(task.taskId) || !finite(task.startedAt) || task.startedAt < 0 || !finite(task.lastActivityAt) ||
        task.lastActivityAt < 0 || !kinds.has(task.rootKind) || !tierValue(task.complexity) ||
        (task.preference !== undefined && task.preference !== "speed" && task.preference !== "quality") ||
        !["open", "ended", "interrupted"].includes(task.status) ||
        (task.rating !== undefined && !ratings.has(task.rating))) return false;
  }
  for (const call of batch.calls ?? []) {
    if (!safeId(call.callId) || !safeId(call.taskId) || !Number.isSafeInteger(call.sequence) || call.sequence < 1 ||
        !phases.has(call.phase) || !kinds.has(call.effectiveKind) || !tierValue(call.floor) || !profiles.has(call.profile) ||
        typeof call.pin !== "boolean" || !sources.has(call.source) || !optionalFinite(call.classificationMs) ||
        !optionalFinite(call.quotaMs) || !optionalFinite(call.selectionMs) || !optionalFinite(call.totalMs) ||
        !decision(call.base) || !decision(call.effective) ||
        (call.blockedReason !== undefined && !blocking.has(call.blockedReason)) ||
        !optionalCount(call.contextMargin) || !optionalCount(call.inputEstimate) || !optionalCount(call.outputEstimate)) return false;
  }
  for (const attempt of batch.attempts ?? []) {
    if (!safeId(attempt.callId) || !Number.isSafeInteger(attempt.ordinal) || attempt.ordinal < 1 ||
        (attempt.purpose !== "main" && attempt.purpose !== "judge") || typeof attempt.providerId !== "string" ||
        attempt.providerId.length !== 64 || typeof attempt.modelId !== "string" || attempt.modelId.length !== 64 ||
        (attempt.effort !== undefined && !efforts.has(attempt.effort)) || !billing.has(attempt.billingClass) ||
        !transports.has(attempt.transport) || (attempt.cause !== undefined && !causes.has(attempt.cause)) ||
        (attempt.stopReason !== undefined && !stops.has(attempt.stopReason)) ||
        !optionalFinite(attempt.firstDeltaMs) || !optionalFinite(attempt.totalMs) ||
        !optionalCount(attempt.inputTokens) || !optionalCount(attempt.outputTokens) ||
        !optionalCount(attempt.cacheReadTokens) || !optionalCount(attempt.cacheWriteTokens) ||
        !optionalMicro(attempt.expectedMicroUsd) || !optionalMicro(attempt.settledMicroUsd) ||
        !states.has(attempt.state)) return false;
  }
  for (const signal of batch.signals ?? []) {
    if (!safeId(signal.callId) || !signalKinds.has(signal.kind) || typeof signal.result !== "string" ||
        !/^[a-z][a-z0-9_-]{0,63}$/.test(signal.result) || !Number.isSafeInteger(signal.day) || signal.day < 0 ||
        !finite(signal.at) || signal.at < 0 ||
        (signal.ordinalStart !== undefined && (!Number.isSafeInteger(signal.ordinalStart) || signal.ordinalStart < 1)) ||
        (signal.ordinalEnd !== undefined && (!Number.isSafeInteger(signal.ordinalEnd) || signal.ordinalEnd < 1)) ||
        (signal.author !== undefined && !safeId(signal.author)) ||
        (signal.preference !== undefined && signal.preference !== "speed" && signal.preference !== "quality") ||
        (signal.rating !== undefined && !ratings.has(signal.rating))) return false;
  }
  for (const entry of batch.deleteSignals ?? []) {
    if (!safeId(entry.callId) || !signalKinds.has(entry.kind)) return false;
  }
  for (const row of batch.quota ?? []) {
    if (typeof row.providerId !== "string" || row.providerId.length !== 64 ||
        typeof row.unit !== "string" || row.unit.length < 1 || row.unit.length > 64 ||
        (row.durationMs !== null && (!finite(row.durationMs) || row.durationMs <= 0)) ||
        !quotaScopes.has(row.scopeClass) || !finite(row.at) || row.at < 0 ||
        (row.remainingMin !== null && (!finite(row.remainingMin) || row.remainingMin < 0 || row.remainingMin > 1)) ||
        !Number.isSafeInteger(row.windowsCurrent) || row.windowsCurrent < 0 ||
        !Number.isSafeInteger(row.windowsExhausted) || row.windowsExhausted < 0 ||
        !Number.isSafeInteger(row.windowsUnknown) || row.windowsUnknown < 0 ||
        (row.used !== null && (!finite(row.used) || row.used < 0)) ||
        (row.limit !== null && (!finite(row.limit) || row.limit <= 0)) ||
        (row.resetAt !== null && (!finite(row.resetAt) || row.resetAt < 0)) ||
        (row.resetKind !== null && row.resetKind !== "incremental" && row.resetKind !== "unspecified") ||
        (row.deltaState !== "known" && row.deltaState !== "unknown") ||
        (row.deltaRemaining !== null && !finite(row.deltaRemaining))) return false;
  }
  return true;
}

function randomSalt(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
}
function digest(salt: string, value: string): string {
  return new Bun.CryptoHasher("sha256").update(salt).update("\0").update(value).digest("hex");
}
function compatibleEfforts(model: Model): readonly string[] {
  return model.thinking?.unverified || model.thinking?.dialectUnverified ? ["native"] : getSupportedStandardEfforts(model);
}

export class ObservationStore {
  readonly directory: string;
  readonly path: string;
  #db: Database | undefined;
  #unavailable = false;
  #failure = false;
  #appendedTasks = 0;
  #attemptCount: number | undefined;
  #attemptVersion: number | undefined;
  #quotaPrevious = new Map<string, QuotaBaseline>();
  #quotaPending = new Map<string, QuotaPending | null>();
  #quotaGeneration = 0;

  constructor(directory: string) {
    this.directory = directory;
    this.path = join(directory, "history.sqlite");
    try {
      this.#open();
    } catch {
      this.#closeDatabase();
      this.#unavailable = true;
    }
  }

  get unavailable(): boolean { return this.#unavailable; }
  get failed(): boolean { return this.#failure || this.#unavailable; }

  #closeDatabase() {
    try { this.#db?.close(); } catch { /* Preserve the original failure. */ }
    this.#db = undefined;
  }

  #open() {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!this.#privateEntry(this.directory, true)) throw new Error("Insecure history directory.");
    let exists = true;
    try { lstatSync(this.path); } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") exists = false;
      else throw error;
    }
    if (!exists) {
      const fd = openSync(this.path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      closeSync(fd);
    }
    if (!this.#privateEntry(this.path, false)) throw new Error("Insecure history file.");
    if (!this.#privateAuxiliaries()) throw new Error("Insecure history auxiliary file.");
    const db = new Database(this.path);
    this.#db = db;
    db.run("PRAGMA foreign_keys = ON");
    db.run("PRAGMA busy_timeout = 0");
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
    if (version > SCHEMA_VERSION) throw new Error("Future history schema.");
    db.query("PRAGMA journal_mode = DELETE").get();
    db.run("PRAGMA secure_delete = ON");
    if (version === 0) {
      db.transaction(() => {
        db.run(`CREATE TABLE control (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          mode TEXT NOT NULL CHECK(mode IN ('on','observe','off')),
          generation INTEGER NOT NULL CHECK(generation >= 1),
          salt TEXT NOT NULL,
          notice_version INTEGER NOT NULL DEFAULT 0 CHECK(notice_version >= 0)
        ) STRICT`);
        db.run(`CREATE TABLE tasks (
          task_id TEXT PRIMARY KEY,
          started_at INTEGER NOT NULL,
          last_activity_at INTEGER NOT NULL,
          root_kind TEXT NOT NULL,
          complexity INTEGER NOT NULL CHECK(complexity BETWEEN 1 AND 4),
          preference TEXT CHECK(preference IN ('speed','quality')),
          status TEXT NOT NULL CHECK(status IN ('open','ended','interrupted')),
          rating TEXT NOT NULL CHECK(rating IN ('solved','failed','unknown')),
          observation_complete INTEGER NOT NULL CHECK(observation_complete IN (0,1)),
          capture_capped INTEGER NOT NULL DEFAULT 0 CHECK(capture_capped IN (0,1))
        ) STRICT`);
        db.run(`CREATE TABLE calls (
          call_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
          sequence INTEGER NOT NULL CHECK(sequence >= 1),
          phase TEXT NOT NULL,
          effective_kind TEXT NOT NULL,
          floor INTEGER NOT NULL CHECK(floor BETWEEN 1 AND 4),
          profile TEXT NOT NULL,
          pin INTEGER NOT NULL CHECK(pin IN (0,1)),
          source TEXT NOT NULL,
          classification_ms REAL,
          quota_ms REAL,
          selection_ms REAL,
          total_ms REAL,
          base_key TEXT,
          base_effort TEXT,
          base_tier INTEGER,
          effective_key TEXT,
          effective_effort TEXT,
          effective_tier INTEGER,
          blocked_reason TEXT,
          context_margin INTEGER,
          input_estimate INTEGER,
          output_estimate INTEGER,
          observation_complete INTEGER NOT NULL CHECK(observation_complete IN (0,1)),
          UNIQUE(task_id, sequence)
        ) STRICT`);
        db.run(`CREATE TABLE attempts (
          call_id TEXT NOT NULL REFERENCES calls(call_id) ON DELETE CASCADE,
          ordinal INTEGER NOT NULL CHECK(ordinal >= 1),
          purpose TEXT NOT NULL CHECK(purpose IN ('main','judge')),
          provider_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          effort TEXT,
          billing_class TEXT NOT NULL,
          transport TEXT NOT NULL CHECK(transport IN ('done','error','partial','abort','unknown')),
          cause TEXT CHECK(cause IN ('auth','quota','billing','rate','server','context','cancel','other')),
          stop_reason TEXT CHECK(stop_reason IN ('stop','length','toolUse','other')),
          first_delta_ms REAL,
          total_ms REAL,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cache_read_tokens INTEGER,
          cache_write_tokens INTEGER,
          expected_micro_usd INTEGER,
          settled_micro_usd INTEGER,
          state TEXT NOT NULL CHECK(state IN ('included','local','settled','uncertain','released','unknown')),
          committed INTEGER NOT NULL CHECK(committed IN (0,1)),
          discarded INTEGER NOT NULL CHECK(discarded IN (0,1)),
          PRIMARY KEY(call_id, ordinal)
        ) STRICT`);
        db.run(`CREATE TABLE signals (
          call_id TEXT NOT NULL REFERENCES calls(call_id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          result TEXT NOT NULL,
          ordinal_start INTEGER,
          ordinal_end INTEGER,
          day INTEGER NOT NULL,
          author TEXT,
          preference TEXT CHECK(preference IN ('speed','quality')),
          rating TEXT CHECK(rating IN ('solved','failed','unknown')),
          at INTEGER NOT NULL,
          PRIMARY KEY(call_id, kind)
        ) STRICT`);
        db.run("INSERT INTO control VALUES (1, 'on', 1, ?, 0)", [randomSalt()]);
        db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }).immediate();
    } else {
      for (const table of ["control", "tasks", "calls", "attempts", "signals"]) {
        const found = db.query<{ name: string }, [string]>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        if (!found) throw new Error("Missing history table.");
      }
      if (!db.query<ControlRow, []>("SELECT * FROM control WHERE singleton = 1").get()) throw new Error("Missing history control.");
      if (version === 1) db.transaction(() => {
        if (db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version !== 1) return;
        db.run("ALTER TABLE tasks ADD COLUMN capture_capped INTEGER NOT NULL DEFAULT 0 CHECK(capture_capped IN (0,1))");
        // Version 1 stopped capture for every incomplete task.
        db.run("UPDATE tasks SET capture_capped = 1 WHERE observation_complete = 0");
        db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }).immediate();
    }
    db.run(`CREATE TABLE IF NOT EXISTS quota (
      provider_id TEXT NOT NULL,
      unit TEXT NOT NULL,
      duration_ms INTEGER,
      scope_class TEXT NOT NULL CHECK(scope_class IN ('shared','model','account','provider')),
      at INTEGER NOT NULL,
      remaining_min REAL,
      windows_current INTEGER NOT NULL CHECK(windows_current >= 0),
      windows_exhausted INTEGER NOT NULL CHECK(windows_exhausted >= 0),
      windows_unknown INTEGER NOT NULL CHECK(windows_unknown >= 0),
      used REAL,
      limit_value REAL,
      reset_at INTEGER,
      reset_kind TEXT CHECK(reset_kind IN ('incremental','unspecified')),
      delta_state TEXT NOT NULL CHECK(delta_state IN ('known','unknown')),
      delta_remaining REAL
    ) STRICT`);
    db.run("CREATE INDEX IF NOT EXISTS quota_series ON quota(provider_id, unit, scope_class, at)");
    if (!this.#privateAuxiliaries()) throw new Error("Insecure history auxiliary file.");
    try {
      db.transaction(() => this.#purgeLocked()).immediate();
    } catch (error) {
      if (!busyError(error)) throw error;
    }
  }

  #privateEntry(path: string, directory: boolean, allowMissing = false): boolean {
    let stat;
    try { stat = lstatSync(path); } catch (error) {
      if (allowMissing && error instanceof Error && "code" in error && error.code === "ENOENT") return true;
      return false;
    }
    if (directory ? !stat.isDirectory() : !stat.isFile()) return false;
    if (process.platform !== "win32") {
      if ((stat.mode & 0o077) !== 0) return false;
      if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return false;
      if (!directory && stat.nlink !== 1) return false;
    }
    return true;
  }

  #privateAuxiliaries(): boolean {
    return this.#privateEntry(`${this.path}-journal`, false, true) &&
      this.#privateEntry(`${this.path}-wal`, false, true) &&
      this.#privateEntry(`${this.path}-shm`, false, true);
  }

  #control(): ControlRow | undefined {
    if (!this.#db) return;
    try { return this.#db.query<ControlRow, []>("SELECT mode, generation, salt, notice_version FROM control WHERE singleton = 1").get() ?? undefined; }
    catch (error) { if (!busyError(error)) this.#unavailable = true; return; }
  }

  #salt(): string {
    const control = this.#control();
    if (!control || typeof control.salt !== "string" || control.salt.trim().length === 0) {
      throw new Error("History salt unavailable.");
    }
    return control.salt;
  }

  state(): { mode: ObservationMode; generation: number } {
    const control = this.#control();
    return control ? { mode: control.mode, generation: control.generation } : { mode: "off", generation: 0 };
  }

  noticeVersion(): number | undefined {
    return this.#control()?.notice_version;
  }

  markNoticeShown(): boolean {
    const control = this.#control();
    if (!control || !this.#db) return false;
    if (control.notice_version >= OBSERVATION_NOTICE_VERSION) return true;
    try {
      this.#db.query("UPDATE control SET notice_version = ? WHERE singleton = 1 AND notice_version < ?")
        .run(OBSERVATION_NOTICE_VERSION, OBSERVATION_NOTICE_VERSION);
      return true;
    } catch (error) {
      if (!busyError(error)) this.#unavailable = true;
      return false;
    }
  }

  quotaRows(candidate: Candidate, windows: readonly QuotaWindow[], now = Date.now()): ObservationQuota[] {
    if (!windows.length) return [];
    const control = this.#control();
    if (!control || typeof control.salt !== "string" || control.salt.trim().length === 0 || control.mode === "off") {
      this.#quotaPending.clear();
      this.#quotaPrevious.clear();
      return [];
    }
    const salt = control.salt;
    if (control.generation !== this.#quotaGeneration) {
      this.#quotaPrevious.clear();
      this.#quotaPending.clear();
      this.#quotaGeneration = control.generation;
    }
    const providerId = this.#providerId(candidate, salt);
    const scopeClassOf = (scope: QuotaWindow["scope"]): QuotaScopeClass => {
      if (scope.sharedGroup || scope.shared === true) return "shared";
      if (scope.modelId !== undefined) return "model";
      if (scope.accountId !== undefined) return "account";
      return "provider";
    };
    const sanitize = (window: QuotaWindow): QuotaWindow => {
      if (window.exhausted && window.remaining !== 0) {
        return { ...window, remaining: undefined, exhausted: false, used: undefined, limit: undefined, conflicting: true };
      }
      if (!window.exhausted && window.remaining === 0) {
        return { ...window, exhausted: true, conflicting: true };
      }
      return window;
    };
    const merged = new Map<string, QuotaWindow>();
    for (const rawWindow of windows) {
      const window = sanitize(rawWindow);
      const windowId = window.windowId ?? window.scope.windowId ?? window.durationMs ?? null;
      const dedupe = window.scope.sharedGroup
        ? JSON.stringify(["shared", window.scope.sharedGroup, window.scope.provider, window.scope.orgId ?? null,
          window.scope.projectId ?? null, window.scope.accountId ?? null, window.scope.tier ?? null,
          windowId, window.unit ?? null, window.resetsAt ?? null])
        : JSON.stringify([window.scope.provider, window.scope.orgId ?? null, window.scope.projectId ?? null,
          window.scope.accountId ?? null, window.scope.modelId ?? null, window.scope.tier ?? null,
          windowId, window.scope.sharedGroup ?? null, window.durationMs ?? null, window.unit ?? null]);
      const existing = merged.get(dedupe);
      if (!existing) {
        merged.set(dedupe, { ...window, ...(windowId !== null ? { windowId } : {}) });
        continue;
      }
      const conflict = existing.conflicting === true || window.conflicting === true ||
        existing.remaining !== window.remaining || existing.used !== window.used || existing.limit !== window.limit ||
        existing.exhausted !== window.exhausted || existing.resetsAt !== window.resetsAt;
      const exhausted = existing.exhausted || window.exhausted || existing.remaining === 0 || window.remaining === 0;
      const remaining = exhausted ? 0
        : fractionValue(existing.remaining) && fractionValue(window.remaining) ? Math.min(existing.remaining, window.remaining)
          : undefined;
      merged.set(dedupe, {
        ...existing,
        remaining, exhausted, ...(conflict ? { conflicting: true } : {}),
        resetsAt: existing.resetsAt === window.resetsAt ? existing.resetsAt : undefined,
        resetKind: existing.resetKind === "incremental" || window.resetKind === "incremental" ? "incremental"
          : existing.resetKind ?? window.resetKind,
        used: existing.used === window.used && existing.limit === window.limit ? existing.used : undefined,
        limit: existing.used === window.used && existing.limit === window.limit ? existing.limit : undefined,
        fetchedAt: Math.max(existing.fetchedAt, window.fetchedAt),
      });
    }
    const groups = new Map<string, { unit: string; durationMs: number | null; scopeClass: QuotaScopeClass; windows: QuotaWindow[] }>();
    for (const window of merged.values()) {
      const unit = typeof window.unit === "string" && window.unit.length ? window.unit : "unknown";
      const durationMs = finite(window.durationMs) && window.durationMs > 0 ? window.durationMs : null;
      const scopeClass = scopeClassOf(window.scope);
      const key = JSON.stringify([providerId, unit, durationMs, scopeClass]);
      let group = groups.get(key);
      if (!group) {
        group = { unit, durationMs, scopeClass, windows: [] };
        groups.set(key, group);
      }
      group.windows.push(window);
    }
    const rows: ObservationQuota[] = [];
    for (const group of groups.values()) {
      const fresh = (window: QuotaWindow) => finite(window.fetchedAt) && window.fetchedAt >= 0 &&
        window.fetchedAt <= now + 30_000 && now - window.fetchedAt <= QUOTA_FRESH_MS &&
        (window.resetsAt === undefined || window.resetsAt > now);
      const values = group.windows.filter(window => fresh(window) && fractionValue(window.remaining))
        .map(window => window.remaining as number);
      const remainingMin = values.length ? Math.min(...values) : null;
      let current = 0;
      let exhausted = 0;
      let unknown = 0;
      for (const window of group.windows) {
        if (!fresh(window) || !fractionValue(window.remaining)) unknown++;
        else if (window.exhausted || window.remaining === 0) exhausted++;
        else current++;
      }
      const single = group.windows.length === 1 ? group.windows[0] : undefined;
      const observed = group.windows.map(window => window.fetchedAt).filter(finite);
      const at = observed.length ? Math.max(...observed) : now;
      const coherent = single && !single.conflicting && group.scopeClass === "provider" &&
        typeof single.unit === "string" && single.unit.length > 0 &&
        single.used !== undefined && single.limit !== undefined && finite(single.used) && finite(single.limit) &&
        single.limit > 0 && single.used >= 0 && single.used <= single.limit &&
        (!fractionValue(single.remaining) || (single.remaining === 0) === (single.used >= single.limit));
      const resetAt = single && finite(single.resetsAt) ? single.resetsAt : null;
      const resetKind = single?.resetKind ?? (group.windows.some(window => window.resetKind === "incremental") ? "incremental"
        : group.windows.some(window => window.resetKind === "unspecified") ? "unspecified" : null);
      const seriesKey = JSON.stringify([providerId, group.unit, group.durationMs, group.scopeClass]);
      const previous = this.#quotaPrevious.get(seriesKey);
      let deltaState: ObservationQuota["deltaState"] = "unknown";
      let deltaRemaining: number | null = null;
      const remaining = single?.remaining;
      const rawLimit = single && finite(single.limit) && single.limit > 0 ? single.limit : null;
      const limitValue = coherent ? single.limit! : null;
      const unambiguous = single && !single.conflicting && group.scopeClass === "provider" &&
        single.resetKind !== "incremental" && finite(single.resetsAt) &&
        typeof single.unit === "string" && single.unit.length > 0 && fractionValue(remaining) &&
        !single.exhausted && remaining > 0 && fresh(single);
      let pending: QuotaPending | null = null;
      if (unambiguous && single && remaining !== undefined) {
        const current: QuotaBaseline = {
          cycleKey: JSON.stringify([providerId, group.unit, group.durationMs, group.scopeClass,
            single.scope.provider, single.scope.orgId ?? null, single.scope.projectId ?? null,
            single.scope.accountId ?? null, single.scope.modelId ?? null, single.scope.tier ?? null,
            single.windowId ?? single.scope.windowId ?? null, single.scope.sharedGroup ?? null,
            single.resetsAt ?? null, rawLimit, limitValue, resetKind]),
          remaining, at, resetAt, resetKind, limit: limitValue,
        };
        const previousFresh = previous && finite(previous.at) && previous.at <= now + 30_000 &&
          now - previous.at <= QUOTA_FRESH_MS && at - previous.at <= QUOTA_FRESH_MS;
        if (previous && at === previous.at && previous.cycleKey === current.cycleKey &&
            previous.remaining === remaining && previous.resetAt === current.resetAt &&
            previous.resetKind === current.resetKind && previous.limit === current.limit) {
          pending = { current, previous: null, deltaKnown: false, deltaRemaining: null, keepBaseline: false };
        } else if (previous && at > previous.at && previousFresh && previous.cycleKey === current.cycleKey &&
            remaining < previous.remaining) {
          const delta = previous.remaining - remaining;
          deltaState = "known";
          deltaRemaining = delta;
          pending = { current, previous, deltaKnown: true, deltaRemaining: delta, keepBaseline: false };
        } else if (previous && at < previous.at) {
          pending = { current: null, previous: null, deltaKnown: false, deltaRemaining: null, keepBaseline: true };
        } else if (previous && at === previous.at) {
          pending = null;
        } else {
          pending = { current, previous: null, deltaKnown: false, deltaRemaining: null, keepBaseline: false };
        }
      } else if (single?.conflicting === true) {
        pending = null;
      } else if (previous && at < previous.at) {
        pending = { current: null, previous: null, deltaKnown: false, deltaRemaining: null, keepBaseline: true };
      } else {
        pending = { current: null, previous: null, deltaKnown: false, deltaRemaining: null, keepBaseline: false };
      }
      this.#quotaPending.set(seriesKey, pending);
      rows.push({
        providerId, unit: group.unit, durationMs: group.durationMs, scopeClass: group.scopeClass, at,
        remainingMin, windowsCurrent: current, windowsExhausted: exhausted, windowsUnknown: unknown,
        used: coherent ? single.used! : null, limit: coherent ? single.limit! : null,
        resetAt, resetKind, deltaState, deltaRemaining,
      });
    }
    return rows;
  }

  #providerId(candidate: Candidate, salt: string): string {
    return digest(salt, JSON.stringify(["quota-provider", candidate.model.provider, candidate.coverage.originHash]));
  }

  quotaProvider(candidate: Candidate): string {
    return this.#providerId(candidate, this.#salt());
  }

  identity(candidate: Candidate): { provider: string; model: string } {
    const salt = this.#salt();
    const model = candidate.model;
    const signature = JSON.stringify([
      routeIdentity(candidate),
      model.contextWindow ?? null,
      model.maxTokens ?? null,
      model.reasoning ?? null,
      model.thinking?.mode ?? null,
      compatibleEfforts(model),
    ]);
    return {
      provider: digest(salt, JSON.stringify(["provider", model.provider])),
      model: digest(salt, JSON.stringify(["model", signature])),
    };
  }

  #attemptsLocked(db: Database): number {
    const version = db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? 0;
    let count = this.#attemptCount;
    if (count === undefined || this.#attemptVersion !== version) {
      count = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM attempts").get()!.count;
      this.#attemptCount = count;
      this.#attemptVersion = version;
    }
    return count;
  }

  #purgeLocked(keepTaskId?: string, now = Date.now()) {
    const db = this.#db!;
    const cutoff = now - OBSERVATION_RETENTION_DAYS * DAY;
    db.query("DELETE FROM tasks WHERE last_activity_at < ? AND task_id != ?").run(cutoff, keepTaskId ?? "");
    let tasks = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM tasks").get()!.count;
    let attempts = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM attempts").get()!.count;
    while (tasks > OBSERVATION_MAX_TASKS || attempts > OBSERVATION_MAX_ATTEMPTS) {
      const victim = db.query<{ task_id: string }, [string]>(
        "SELECT task_id FROM tasks WHERE task_id != ? ORDER BY last_activity_at ASC, started_at ASC LIMIT 1",
      ).get(keepTaskId ?? "");
      if (!victim) break;
      const victimAttempts = db.query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM attempts WHERE call_id IN (SELECT call_id FROM calls WHERE task_id = ?)",
      ).get(victim.task_id)!.count;
      db.query("DELETE FROM tasks WHERE task_id = ?").run(victim.task_id);
      tasks--;
      attempts -= victimAttempts;
    }
    const quota = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'quota'").get();
    if (quota) {
      db.query("DELETE FROM quota WHERE at < ?").run(cutoff);
      db.run(`DELETE FROM quota WHERE rowid NOT IN (SELECT rowid FROM quota ORDER BY rowid DESC LIMIT ${OBSERVATION_MAX_QUOTA})`);
    }
    this.#attemptCount = attempts;
  }

  append(batch: ObservationBatch, generation: number): boolean {
    if (!this.#db || this.#unavailable) return false;
    this.#failure = false;
    if (!this.#privateEntry(this.directory, true) || !this.#privateEntry(this.path, false) || !this.#privateAuxiliaries()) {
      this.#unavailable = true;
      this.#quotaPending.clear();
      this.#quotaPrevious.clear();
      return false;
    }
    if (!validBatch(batch)) {
      this.#quotaPending.clear();
      return false;
    }
    try {
      const baselines = new Map<string, QuotaBaseline | null>();
      const committed = this.#db.transaction(() => {
        const control = this.#control();
        if (!control || control.mode === "off" || control.generation !== generation) {
          this.#quotaPending.clear();
          if (!control || control.mode === "off" || control.generation !== this.#quotaGeneration) {
            this.#quotaPrevious.clear();
            this.#quotaGeneration = control?.generation ?? 0;
          }
          return false;
        }
        const db = this.#db!;
        let newTask = false;
        if (batch.task) {
          const task = batch.task;
          const exists = db.query<{ task_id: string }, [string]>("SELECT task_id FROM tasks WHERE task_id = ?").get(task.taskId);
          newTask = !exists;
          db.query(`INSERT INTO tasks(task_id, started_at, last_activity_at, root_kind, complexity, preference, status, rating, observation_complete)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(task_id) DO UPDATE SET
              last_activity_at = excluded.last_activity_at,
              root_kind = excluded.root_kind,
              complexity = excluded.complexity,
              preference = excluded.preference,
              status = excluded.status,
              rating = excluded.rating,
              observation_complete = CASE WHEN tasks.observation_complete = 0 OR excluded.observation_complete = 0
                THEN 0 ELSE 1 END`).run(
            task.taskId, task.startedAt, task.lastActivityAt, task.rootKind, task.complexity,
            task.preference ?? null, task.status, task.rating ?? "unknown", task.observationComplete === false ? 0 : 1);
        }
        let taskId = batch.task?.taskId ?? batch.calls?.[0]?.taskId;
        if (!taskId && batch.attempts?.length) {
          taskId = db.query<{ task_id: string }, [string]>("SELECT task_id FROM calls WHERE call_id = ?")
            .get(batch.attempts[0]!.callId)?.task_id;
        }
        const taskState = taskId
          ? db.query<{ capture_capped: number }, [string]>("SELECT capture_capped FROM tasks WHERE task_id = ?").get(taskId)
          : undefined;
        let capped = taskState?.capture_capped === 1;
        const attemptsForTask = taskId && batch.attempts?.length
          ? db.query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM attempts WHERE call_id IN (SELECT call_id FROM calls WHERE task_id = ?)").get(taskId)!.count
          : 0;
        let newAttempts = 0;
        const seenAttempts = new Set<string>();
        for (const attempt of batch.attempts ?? []) {
          const key = `${attempt.callId}\0${attempt.ordinal}`;
          if (seenAttempts.has(key)) continue;
          seenAttempts.add(key);
          const exists = db.query<{ found: number }, [string, number]>(
            "SELECT 1 AS found FROM attempts WHERE call_id = ? AND ordinal = ?").get(attempt.callId, attempt.ordinal);
          if (!exists) newAttempts++;
        }
        if (taskId && attemptsForTask + newAttempts > OBSERVATION_MAX_ATTEMPTS) {
          db.query("UPDATE tasks SET observation_complete = 0, capture_capped = 1 WHERE task_id = ?").run(taskId);
          capped = true;
        }
        const attemptsBefore = !capped && newAttempts > 0 ? this.#attemptsLocked(db) : undefined;
        const explicitSignals = !batch.calls?.length && !batch.attempts?.length &&
          ((batch.signals?.length ?? 0) > 0 || (batch.deleteSignals?.length ?? 0) > 0);
        let insertedAttempts = 0;
        if (!capped) {
        for (const call of batch.calls ?? []) {
          db.query(`INSERT OR IGNORE INTO calls(call_id, task_id, sequence, phase, effective_kind, floor, profile, pin, source,
            classification_ms, quota_ms, selection_ms, total_ms, base_key, base_effort, base_tier,
            effective_key, effective_effort, effective_tier, blocked_reason, context_margin, input_estimate, output_estimate,
            observation_complete) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            call.callId, call.taskId, call.sequence, call.phase, call.effectiveKind, call.floor, call.profile,
            call.pin ? 1 : 0, call.source, call.classificationMs ?? null, call.quotaMs ?? null, call.selectionMs ?? null,
            call.totalMs ?? null, call.base?.key ?? null, call.base?.effort ?? null, call.base?.tier ?? null,
            call.effective?.key ?? null, call.effective?.effort ?? null, call.effective?.tier ?? null,
            call.blockedReason ?? null, call.contextMargin ?? null, call.inputEstimate ?? null, call.outputEstimate ?? null,
            call.observationComplete === false ? 0 : 1);
        }
        for (const attempt of batch.attempts ?? []) {
          insertedAttempts += db.query(`INSERT OR IGNORE INTO attempts(call_id, ordinal, purpose, provider_id, model_id, effort, billing_class,
            transport, cause, stop_reason, first_delta_ms, total_ms, input_tokens, output_tokens, cache_read_tokens,
            cache_write_tokens, expected_micro_usd, settled_micro_usd, state, committed, discarded)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            attempt.callId, attempt.ordinal, attempt.purpose, attempt.providerId, attempt.modelId, attempt.effort ?? null,
            attempt.billingClass, attempt.transport, attempt.cause ?? null, attempt.stopReason ?? null,
            attempt.firstDeltaMs ?? null, attempt.totalMs ?? null, attempt.inputTokens ?? null, attempt.outputTokens ?? null,
            attempt.cacheReadTokens ?? null, attempt.cacheWriteTokens ?? null, attempt.expectedMicroUsd ?? null,
            attempt.settledMicroUsd ?? null, attempt.state, attempt.committed ? 1 : 0, attempt.discarded ? 1 : 0).changes;
        }
        }
        let purged = false;
        if (batch.attempts?.length) {
          const attempts = attemptsBefore !== undefined && insertedAttempts > 0
            ? attemptsBefore + insertedAttempts
            : this.#attemptsLocked(db);
          if (attempts > OBSERVATION_MAX_ATTEMPTS) {
            this.#purgeLocked(taskId);
            purged = true;
          } else if (attemptsBefore !== undefined && insertedAttempts > 0) {
            this.#attemptCount = attempts;
          }
        }
        if (!capped || explicitSignals) {
        for (const entry of batch.deleteSignals ?? []) {
          db.query("DELETE FROM signals WHERE call_id = ? AND kind = ?").run(entry.callId, entry.kind);
        }
        for (const signal of batch.signals ?? []) {
          db.query(`INSERT INTO signals(call_id, kind, result, ordinal_start, ordinal_end, day, author, preference, rating, at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(call_id, kind) DO UPDATE SET
              result = excluded.result,
              ordinal_start = excluded.ordinal_start,
              ordinal_end = excluded.ordinal_end,
              day = excluded.day,
              author = excluded.author,
              preference = excluded.preference,
              rating = excluded.rating,
              at = excluded.at`).run(
            signal.callId, signal.kind, signal.result, signal.ordinalStart ?? null, signal.ordinalEnd ?? null,
            signal.day, signal.author ?? null, signal.preference ?? null, signal.rating ?? null, signal.at);
        }
        }
        const seriesMatched = new Set<string>();
        const seriesConflict = new Set<string>();
        for (const row of batch.quota ?? []) {
          const seriesKey = JSON.stringify([row.providerId, row.unit, row.durationMs, row.scopeClass]);
          const pending = this.#quotaPending.get(seriesKey);
          let evidenceMatches = false;
          let conflict = false;
          let unsupportedDeltaClaim = false;
          let clearReset = false;
          if (pending === null) {
            conflict = true;
            clearReset = true;
          } else if (pending) {
            const current = pending.current;
            if (!current) {
              if (row.deltaState === "known") unsupportedDeltaClaim = true;
            } else {
              evidenceMatches = current.at === row.at && row.remainingMin !== null &&
                current.remaining === row.remainingMin && current.resetAt === row.resetAt &&
                current.resetKind === row.resetKind && current.limit === row.limit;
              if (!evidenceMatches) {
                conflict = true;
                clearReset = true;
              } else {
                seriesMatched.add(seriesKey);
                if (row.deltaState === "known") {
                  const expected = pending.deltaRemaining;
                  if (!pending.deltaKnown || !pending.previous || expected === null ||
                      !finite(row.deltaRemaining) || row.remainingMin === null ||
                      Math.abs(expected - (pending.previous.remaining - row.remainingMin)) > 1e-12 ||
                      Math.abs(row.deltaRemaining - expected) > 1e-12) {
                    conflict = true;
                    clearReset = true;
                  }
                }
              }
            }
          } else if (row.deltaState === "known") {
            unsupportedDeltaClaim = true;
          }
          const existing = db.query<{ rowid: number; remaining_min: number | null; windows_current: number;
            windows_exhausted: number; windows_unknown: number; used: number | null; limit_value: number | null;
            reset_at: number | null; reset_kind: string | null; delta_state: string; delta_remaining: number | null },
            [string, string, number | null, string, number]>(`SELECT
            rowid, remaining_min, windows_current, windows_exhausted, windows_unknown, used, limit_value, reset_at, reset_kind,
            delta_state, delta_remaining FROM quota
            WHERE provider_id = ? AND unit = ? AND duration_ms IS ? AND scope_class = ? AND at = ?`).get(
            row.providerId, row.unit, row.durationMs, row.scopeClass, row.at);
          let deltaState: "known" | "unknown" = "unknown";
          let deltaRemaining: number | null = null;
          const currentRemaining = row.remainingMin;
          const claimedDelta = row.deltaRemaining;
          if (!existing && evidenceMatches && !conflict && pending?.current && pending.deltaKnown && pending.previous &&
              pending.deltaRemaining !== null && row.deltaState === "known" && finite(claimedDelta) &&
              currentRemaining !== null) {
            const previous = pending.previous;
            const newer = db.query<{ found: number }, [string, string, number | null, string, number]>(
              `SELECT 1 AS found FROM quota WHERE provider_id = ? AND unit = ? AND duration_ms IS ? AND scope_class = ? AND at > ? LIMIT 1`,
            ).get(row.providerId, row.unit, row.durationMs, row.scopeClass, previous.at);
            if (!newer) {
              const committed = db.query<{ at: number; remaining_min: number | null; reset_at: number | null;
                reset_kind: string | null; limit_value: number | null },
                [string, string, number | null, string, number]>(`SELECT at, remaining_min, reset_at, reset_kind, limit_value
                FROM quota WHERE provider_id = ? AND unit = ? AND duration_ms IS ? AND scope_class = ? AND at = ?
                ORDER BY rowid DESC LIMIT 1`).get(
                row.providerId, row.unit, row.durationMs, row.scopeClass, previous.at);
              if (committed && committed.at === previous.at &&
                  committed.remaining_min !== null && committed.remaining_min === previous.remaining &&
                  committed.remaining_min > currentRemaining &&
                  row.resetAt !== null && committed.reset_at === row.resetAt &&
                  committed.limit_value === row.limit &&
                  committed.reset_kind === row.resetKind && row.resetKind !== "incremental" &&
                  previous.at < row.at && previous.cycleKey === pending.current.cycleKey &&
                  previous.resetAt === row.resetAt && previous.limit === row.limit &&
                  previous.resetKind === row.resetKind) {
                const computed = committed.remaining_min - currentRemaining;
                if (Math.abs(computed - pending.deltaRemaining) <= 1e-12 &&
                    Math.abs(computed - claimedDelta) <= 1e-12) {
                  deltaState = "known";
                  deltaRemaining = computed;
                } else {
                  conflict = true;
                }
              } else {
                conflict = true;
              }
            } else {
              conflict = true;
            }
          }
          if (existing) {
            const sameCounters = existing.used === row.used && existing.limit_value === row.limit;
            const sameReset = existing.reset_at === row.resetAt && existing.reset_kind === row.resetKind;
            const sameReading = existing.remaining_min === row.remainingMin &&
              existing.windows_current === row.windowsCurrent && existing.windows_exhausted === row.windowsExhausted &&
              existing.windows_unknown === row.windowsUnknown && sameCounters && sameReset;
            const existingDelta = existing.delta_remaining;
            const exactKnownReplay = sameReading && existing.delta_state === "known" && existingDelta !== null &&
              row.deltaState === "known" && finite(claimedDelta) &&
              Math.abs(claimedDelta - existingDelta) <= 1e-12;
            if (!sameReading) {
              conflict = true;
              clearReset = true;
            }
            if (row.deltaState === "known" && !exactKnownReplay) {
              conflict = true;
              clearReset = true;
            }
            if (unsupportedDeltaClaim && !exactKnownReplay) {
              conflict = true;
              clearReset = true;
            }
            if (!conflict && sameReading && existing.delta_state === "known" && existingDelta !== null &&
                finite(existingDelta)) {
              deltaState = "known";
              deltaRemaining = existingDelta;
            }
            const exhausted = Math.max(existing.windows_exhausted, row.windowsExhausted);
            const remaining = existing.remaining_min === 0 || row.remainingMin === 0 || exhausted > 0 ? 0
              : existing.remaining_min === null || row.remainingMin === null ? null
                : Math.min(existing.remaining_min, row.remainingMin);
            const resetKind = existing.reset_kind === "incremental" || row.resetKind === "incremental" ? "incremental"
              : sameReset ? existing.reset_kind : null;
            db.query(`UPDATE quota SET remaining_min = ?, windows_current = ?, windows_exhausted = ?,
              windows_unknown = ?, used = ?, limit_value = ?, reset_at = ?, reset_kind = ?,
              delta_state = ?, delta_remaining = ? WHERE rowid = ?`).run(
              remaining, Math.min(existing.windows_current, row.windowsCurrent),
              Math.max(existing.windows_exhausted, row.windowsExhausted),
              Math.max(existing.windows_unknown, row.windowsUnknown),
              sameCounters ? existing.used : null, sameCounters ? existing.limit_value : null,
              clearReset ? null : sameReset ? existing.reset_at : null,
              clearReset ? null : resetKind,
              deltaState, deltaRemaining, existing.rowid);
          } else {
            if (unsupportedDeltaClaim) {
              conflict = true;
              clearReset = true;
            }
            db.query(`INSERT INTO quota(provider_id, unit, duration_ms, scope_class, at, remaining_min,
              windows_current, windows_exhausted, windows_unknown, used, limit_value, reset_at, reset_kind,
              delta_state, delta_remaining) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
              row.providerId, row.unit, row.durationMs, row.scopeClass, row.at, row.remainingMin,
              row.windowsCurrent, row.windowsExhausted, row.windowsUnknown, row.used, row.limit,
              clearReset ? null : row.resetAt, clearReset ? null : row.resetKind, deltaState, deltaRemaining);
          }
          if (conflict) seriesConflict.add(seriesKey);
        }
        if (batch.quota?.length) {
          const series = new Set(batch.quota.map(row => JSON.stringify([row.providerId, row.unit, row.durationMs, row.scopeClass])));
          for (const key of series) {
            const pending = this.#quotaPending.get(key);
            const current = pending?.current ?? null;
            if (pending === undefined) continue;
            if (!pending) {
              baselines.set(key, null);
            } else if (!current) {
              if (pending.keepBaseline && !seriesConflict.has(key)) continue;
              baselines.set(key, null);
            } else {
              baselines.set(key, seriesMatched.has(key) && !seriesConflict.has(key) ? current : null);
            }
          }
          db.run(`DELETE FROM quota WHERE rowid NOT IN (SELECT rowid FROM quota ORDER BY rowid DESC LIMIT ${OBSERVATION_MAX_QUOTA})`);
        }
        if (newTask) this.#appendedTasks++;
        if (this.#appendedTasks >= 100) {
          if (!purged) this.#purgeLocked(taskId);
          this.#appendedTasks = 0;
        }
        return true;
      }).immediate();
      if (committed) {
        for (const [key, next] of baselines) {
          if (next) this.#quotaPrevious.set(key, next); else this.#quotaPrevious.delete(key);
        }
      } else {
        this.#attemptCount = undefined;
        this.#attemptVersion = undefined;
      }
      this.#quotaPending.clear();
      return committed;
    } catch (error) {
      this.#failure = true;
      this.#quotaPending.clear();
      this.#attemptCount = undefined;
      this.#attemptVersion = undefined;
      if (!busyError(error)) {
        this.#unavailable = true;
        this.#quotaPrevious.clear();
      }
      return false;
    }
  }

  #management<T>(fn: () => T): T {
    if (!this.#db || this.#unavailable) throw new Error("Local history is unavailable.");
    this.#db.run("PRAGMA busy_timeout = 1500");
    try { return fn(); } finally {
      try { this.#db?.run("PRAGMA busy_timeout = 0"); } catch { /* The connection is already closed. */ }
    }
  }

  setMode(mode: ObservationMode): void {
    if (mode !== "on" && mode !== "observe" && mode !== "off") throw new Error("Invalid observation mode.");
    this.#management(() => {
      this.#db!.transaction(() => {
        this.#db!.query(`UPDATE control SET mode = ?, generation = generation + 1,
          notice_version = CASE WHEN ? = 'off' THEN notice_version ELSE MAX(notice_version, ?) END WHERE singleton = 1`)
          .run(mode, mode, OBSERVATION_NOTICE_VERSION);
      }).immediate();
    });
    this.#quotaPrevious.clear();
    this.#quotaPending.clear();
  }

  clear(): void {
    this.#management(() => {
      this.#db!.transaction(() => {
        const db = this.#db!;
        db.run("DELETE FROM tasks");
        const quota = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'quota'").get();
        if (quota) db.run("DELETE FROM quota");
        db.query("UPDATE control SET salt = ?, generation = generation + 1 WHERE singleton = 1").run(randomSalt());
        this.#appendedTasks = 0;
        this.#attemptCount = undefined;
        this.#attemptVersion = undefined;
        this.#quotaPrevious.clear();
        this.#quotaPending.clear();
      }).immediate();
    });
  }

  signals(callId?: string): ObservationSignal[] {
    if (!this.#db || this.#unavailable) return [];
    try {
      const rows = callId
        ? this.#db.query<Record<string, unknown>, [string]>(`SELECT call_id, kind, result, ordinal_start, ordinal_end,
            day, author, preference, rating, at FROM signals WHERE call_id = ? ORDER BY at, kind`).all(callId)
        : this.#db.query<Record<string, unknown>, []>(`SELECT call_id, kind, result, ordinal_start, ordinal_end,
            day, author, preference, rating, at FROM signals ORDER BY at, kind`).all();
      return rows.map(row => ({
        callId: row.call_id as string, kind: row.kind as ObservationSignalKind, result: row.result as string,
        ...(row.ordinal_start !== null ? { ordinalStart: row.ordinal_start as number } : {}),
        ...(row.ordinal_end !== null ? { ordinalEnd: row.ordinal_end as number } : {}),
        day: row.day as number,
        ...(row.author !== null ? { author: row.author as string } : {}),
        ...(row.preference !== null ? { preference: row.preference as "speed" | "quality" } : {}),
        ...(row.rating !== null ? { rating: row.rating as ObservationRating } : {}),
        at: row.at as number,
      }));
    } catch { return []; }
  }

  deleteSignals(entries: readonly { callId: string; kind: ObservationSignalKind }[], generation: number): boolean {
    if (!entries.length) return true;
    if (!this.#db || this.#unavailable) return false;
    try {
      return this.#db.transaction(() => {
        const control = this.#control();
        if (!control || control.mode === "off" || control.generation !== generation) return false;
        for (const entry of entries) {
          this.#db!.query("DELETE FROM signals WHERE call_id = ? AND kind = ?").run(entry.callId, entry.kind);
        }
        return true;
      }).immediate();
    } catch (error) {
      this.#failure = true;
      if (!busyError(error)) this.#unavailable = true;
      return false;
    }
  }

  deleteTaskSignals(taskId: string, kinds: readonly ObservationSignalKind[], generation: number): boolean {
    if (!kinds.length) return true;
    if (!this.#db || this.#unavailable) return false;
    try {
      return this.#db.transaction(() => {
        const control = this.#control();
        if (!control || control.mode === "off" || control.generation !== generation) return false;
        for (const kind of kinds) {
          this.#db!.query(`DELETE FROM signals WHERE kind = ?
            AND call_id IN (SELECT call_id FROM calls WHERE task_id = ?)`).run(kind, taskId);
        }
        return true;
      }).immediate();
    } catch (error) {
      this.#failure = true;
      if (!busyError(error)) this.#unavailable = true;
      return false;
    }
  }

  summary(): { attempts: number; deliveries: number; errors: number; costKnown: number } {
    if (!this.#db || this.#unavailable) return { attempts: 0, deliveries: 0, errors: 0, costKnown: 0 };
    try {
      const row = this.#db.query<{ attempts: number; deliveries: number; errors: number; known: number }, []>(`SELECT
        COUNT(*) AS attempts,
        COALESCE(SUM(CASE WHEN transport = 'done' THEN 1 ELSE 0 END), 0) AS deliveries,
        COALESCE(SUM(CASE WHEN transport != 'done' THEN 1 ELSE 0 END), 0) AS errors,
        COALESCE(SUM(CASE WHEN state IN ('settled','included','local') THEN 1 ELSE 0 END), 0) AS known
        FROM attempts`).get()!;
      return { attempts: row.attempts, deliveries: row.deliveries, errors: row.errors, costKnown: row.known };
    } catch { return { attempts: 0, deliveries: 0, errors: 0, costKnown: 0 }; }
  }

  close(): void {
    this.#closeDatabase();
  }
}
