import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AfterToolCallContext, AfterToolCallResult } from "@oh-my-pi/pi-agent-core";
import { Effort, streamSimple, type AssistantMessage, type Context, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { resolvedApiKeyBearer, type ApiKeyResolution, type ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error/classes";
import { isAccountScopedCapText, isBillingCapUsageLimit, parseRateLimitReason } from "@oh-my-pi/pi-ai/error/rate-limit";
import { extractProviderRetryHint, getRetryAfterMsFromHeaders, getShouldRetryFromHeaders } from "@oh-my-pi/pi-ai/utils/retry-after";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import { createApiKeyResolver } from "@oh-my-pi/pi-coding-agent/config/api-key-resolver";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgRetry } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { deriveCall, selectRoutes, type CallNeeds, type Route, type Tier } from "../core/decision";
import { RouteHistory } from "../core/history";
import { observedCharge, rateBound, verifyMeteredRequest } from "../core/pricing";
import { persistIntent, restoreIntent, type BranchIntent } from "./intent";
import { explainRank } from "./diagnostics";
import { efforts, type EffortChoice, type Policy, type TaskKind } from "../core/policy";
import { quotaFor, type QuotaWindow } from "../core/quota";
import { UsageLedger } from "../runtime/ledger";
import {
  ObservationStore, OBSERVATION_NOTICE, OBSERVATION_NOTICE_VERSION, OBSERVATION_WARNING,
  type AttemptCause, type AttemptState, type AttemptStop, type AttemptTransport, type BillingClass,
  type BlockingReason, type ObservationAttempt, type ObservationBatch, type ObservationCall,
  type ObservationSignal, type ObservationSource, type ObservationTask,
} from "../runtime/observations";
import { PolicyStore } from "../runtime/policy-store";
import { allowedModels, modelKey, modelOrigin, permittedCandidates, type Candidate } from "./catalog";
import { AUTO_PROVIDER, isAuto } from "./model";
import { NativeAdvisor } from "./judge";
import { OutcomeTracker, type FeedbackAction } from "./outcomes";
import { QuotaCache } from "./quota";

const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const toEffort: Record<Exclude<EffortChoice, "off">, Effort> = {
  minimal: Effort.Minimal, low: Effort.Low, medium: Effort.Medium, high: Effort.High, xhigh: Effort.XHigh, max: Effort.Max,
};

function isEffort(level: string): level is EffortChoice { return efforts.some(effort => effort === level); }
function idOf(credential: ApiKeyResolution): number | undefined { return typeof credential === "object" ? credential.credentialId : undefined; }

function prefixDigest(context: Context, length: number) {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(JSON.stringify([context.systemPrompt, context.tools, context.inactiveTools, context.supersededTools]));
  for (let i = 0; i < length; i++) hash.update(JSON.stringify(context.messages[i]));
  return hash.digest("hex");
}
const quotaBlock = "Auto could not verify enough quota for the selected account. Open /auto usage or choose a physical model.";
function classifyFailure(status: number | undefined, message: string): AttemptCause {
  if (status === 401) return "auth";
  if (isBillingCapUsageLimit(status, message)) return "billing";
  if (status === 402 || (status === 429 && parseRateLimitReason(message) === "QUOTA_EXHAUSTED") ||
      ((status === 403 || status === 429) && /\b(?:this|your) account\b/i.test(message) && isAccountScopedCapText(message))) return "quota";
  if (status === 429) return "rate";
  if (status !== undefined && [500, 502, 503, 504].includes(status)) return "server";
  if (status === 413 || /context (?:length|window)|too many tokens|maximum context/i.test(message)) return "context";
  return "other";
}
type CredentialRetry = { kind: "refresh" | "sibling"; credentialId: number; resolve: () => Promise<ApiKeyResolution> };
type AttemptError = {
  kind: "error"; message: AssistantMessage; committed: boolean; credentialRetry?: CredentialRetry;
  retryAfter?: number; shouldRetry?: boolean;
};
interface ActiveObservationTask {
  taskId: string;
  sessionId: string;
  intent: BranchIntent;
  taskTimestamp: number;
  inputEntry?: string | null;
  startedAt: number;
  lastActivityAt: number;
  rootKind: TaskKind;
  complexity: Tier;
  preference?: "speed" | "quality";
  status: "open" | "ended" | "interrupted";
  rating: "solved" | "failed" | "unknown";
  observationComplete: boolean;
  sequence: number;
  generation: number;
}
interface PendingObservation {
  store: ObservationStore;
  generation: number;
  session: AgentSession;
  sessionId: string;
  intent?: BranchIntent;
  callId: string;
  startedAt: number;
  task?: ObservationTask;
  taskId?: string;
  sequence?: number;
  activeTask?: ActiveObservationTask;
  attempts: ObservationAttempt[];
  nextOrdinal: number;
  quotaMs: number;
  classificationMs: number;
  selectionMs: number;
  phase?: CallNeeds["stage"];
  effectiveKind?: TaskKind;
  floor?: Tier;
  profile?: Policy["profile"];
  pin?: boolean;
  outputEstimate?: number;
  source?: ObservationSource;
  base?: Route;
  effective?: Route;
  blockedReason?: BlockingReason;
  signals: ObservationSignal[];
  quotaSnapshots: { candidate: Candidate; windows: readonly QuotaWindow[] }[];
}

export class InferenceRouter {
  readonly store: PolicyStore;
  #session: AgentSession | undefined;
  #assertDispatchModel: ((model: Model) => void) | undefined;
  #ledger: UsageLedger | undefined;
  #dispatch: ReturnType<typeof createSettingsAwareStreamFn> | undefined;
  #tokenizers = new WeakMap<Model, Tokenizer>();
  #quota = new QuotaCache();
  #refreshing = false;
  #advisor = new NativeAdvisor();
  #cooldowns = new Map<string, number>();
  #intent: BranchIntent | undefined;
  #busy = false;
  #status: ((text: string | undefined) => void) | undefined;
  #decision: string | undefined;
  #physical: string | undefined;
  #history = new RouteHistory();
  #heat: { digest: string; length: number; expires: number; credential: number; origin: string; provider: string } | undefined;
  #observations: ObservationStore | undefined;
  #historyNotice: ((message: string) => void) | undefined;
  #historyWarningShown = false;
  #observationTask: ActiveObservationTask | undefined;
  #runObservationTaskId: string | undefined;
  #modelSelectionRevision = 0;
  #outcomes: OutcomeTracker;

  constructor(agentDir: string, assertDispatchModel?: (model: Model) => void) {
    this.store = new PolicyStore(agentDir);
    this.#assertDispatchModel = assertDispatchModel;
    this.#outcomes = new OutcomeTracker({
      active: session => this.#outcomesActive(session),
      emit: signals => this.#emitOutcomeSignals(signals),
      deleteSignals: entries => this.#deleteOutcomeSignals(entries),
      deleteTaskSignals: (taskId, kinds) => this.#deleteOutcomeTaskSignals(taskId, kinds),
      setTaskRating: rating => this.#setOutcomeTaskRating(rating),
      commitFeedback: input => this.#commitOutcomeFeedback(input),
    });
  }
  attach(session: AgentSession): void {
    this.#session = session;
    this.#dispatch = createSettingsAwareStreamFn(session.settings, streamSimple, { disableServerSideFallback: true });
    const unsubscribe = session.subscribe(event => {
      if (event.type === "model_changed") {
        this.#modelSelectionRevision++;
        if (!isAuto(session.model)) this.resetIntent();
      } else if (event.type === "turn_end") {
        this.#outcomes.turnEnd(session, event);
      } else if (event.type === "agent_end") {
        const lastAssistant = [...(event.messages ?? [])].reverse().find(message => message.role === "assistant");
        const interrupted = lastAssistant?.role === "assistant" &&
          (lastAssistant.stopReason === "aborted" || lastAssistant.stopReason === "error");
        this.#outcomes.agentEnd(session, interrupted);
        this.#closeObservationTask(session, interrupted);
      }
    });
    session.addDisposer(() => {
      unsubscribe();
      this.#ledger?.close();
      this.#observations?.close();
      this.#observations = undefined;
      this.#observationTask = undefined;
      this.#runObservationTaskId = undefined;
      this.#outcomes.reset();
      this.#session = undefined;
    });
  }
  setStatusSink(sink: (text: string | undefined) => void): void { this.#status = sink; }
  setHistoryNotice(sink: ((message: string) => void) | undefined): void {
    this.#historyNotice = sink;
    this.#historyWarningShown = false;
  }
  resetIntent(): void {
    this.#intent = undefined;
    this.#decision = this.#physical = this.#heat = undefined;
    this.#history.clear();
    this.#observationTask = undefined;
    this.#runObservationTaskId = undefined;
    this.#outcomes.reset();
    this.#advisor = new NativeAdvisor();
    this.#status?.(undefined);
  }
  observeTool(context: AfterToolCallContext, override: AfterToolCallResult | void): void {
    if (!this.#session || !isAuto(this.#session.model)) return;
    this.#outcomes.observeTool(this.#session, context, override);
  }
  compact(): void {
    this.invalidateContext();
    this.#outcomes.compact();
  }
  learningChanged(): void {
    this.#observationTask = undefined;
    this.#runObservationTaskId = undefined;
    this.#outcomes.reset();
  }
  feedback(action: FeedbackAction): string {
    const session = this.#session;
    if (!session || session.sessionManager.getSessionFile() === undefined) return "No current Auto task to rate.";
    const path = join(this.store.directory, "history.sqlite");
    if (!this.#observations && !existsSync(path)) return "No current Auto task to rate.";
    if (!this.#observations) {
      try { this.#observations = new ObservationStore(this.store.directory); }
      catch { return "No current Auto task to rate."; }
    }
    const store = this.#observations;
    if (store.unavailable) return "No current Auto task to rate.";
    const state = store.state();
    if (state.mode === "off") return "No current Auto task to rate.";
    const closed = this.#outcomes.lastClosed();
    if (!closed || closed.sessionId !== session.sessionId || !this.#observationTask ||
        closed.taskId !== this.#observationTask.taskId || closed.generation !== state.generation) {
      return "No current Auto task to rate.";
    }
    return this.#outcomes.feedback(action);
  }
  #taskRow(active: ActiveObservationTask, now = Date.now()): ObservationTask {
    return {
      taskId: active.taskId, startedAt: active.startedAt, lastActivityAt: Math.max(active.lastActivityAt, now),
      rootKind: active.rootKind, complexity: active.complexity, preference: active.preference,
      status: active.status, rating: active.rating, observationComplete: active.observationComplete,
    };
  }
  #outcomesActive(session: AgentSession): { taskId: string; generation: number } | undefined {
    if (this.#session !== session) return;
    const active = this.#observationTask;
    if (!active || active.sessionId !== session.sessionId || this.#runObservationTaskId !== active.taskId) return;
    return { taskId: active.taskId, generation: active.generation };
  }
  #emitOutcomeSignals(signals: readonly ObservationSignal[]): boolean {
    if (!signals.length) return true;
    const active = this.#observationTask;
    const store = this.#observations;
    if (!active || !store || store.unavailable) return false;
    const now = Date.now();
    active.lastActivityAt = Math.max(active.lastActivityAt, now);
    try {
      const ok = store.append({ task: this.#taskRow(active, now), signals: [...signals] }, active.generation);
      if (!ok) {
        if (store.failed) {
          active.observationComplete = false;
          this.#warnHistory();
        } else if (this.#observationTask === active) {
          this.#observationTask = undefined;
        }
      }
      return ok;
    } catch { this.#warnHistory(); return false; }
  }
  #deleteOutcomeSignals(entries: readonly { callId: string; kind: ObservationSignal["kind"] }[]): boolean {
    if (!entries.length) return true;
    const active = this.#observationTask;
    const store = this.#observations;
    if (!active || !store || store.unavailable) return false;
    try {
      const ok = store.deleteSignals(entries, active.generation);
      if (!ok && store.failed) this.#warnHistory();
      return ok;
    } catch { this.#warnHistory(); return false; }
  }
  #deleteOutcomeTaskSignals(taskId: string, kinds: readonly ObservationSignal["kind"][]): boolean {
    if (!kinds.length) return true;
    const active = this.#observationTask;
    const store = this.#observations;
    if (!active || !store || store.unavailable) return false;
    try {
      const ok = store.deleteTaskSignals(taskId, kinds, active.generation);
      if (!ok && store.failed) this.#warnHistory();
      return ok;
    } catch { this.#warnHistory(); return false; }
  }
  #commitOutcomeFeedback(input: {
    deleteSignals?: readonly { callId: string; kind: ObservationSignal["kind"] }[];
    signals?: readonly ObservationSignal[];
    rating?: "solved" | "failed" | "unknown";
  }): boolean {
    const active = this.#observationTask;
    const store = this.#observations;
    if (!active || !store || store.unavailable) return false;
    const now = Date.now();
    const previousRating = active.rating;
    const previousActivity = active.lastActivityAt;
    if (input.rating !== undefined) active.rating = input.rating;
    active.lastActivityAt = Math.max(active.lastActivityAt, now);
    try {
      const ok = store.append({
        ...(input.rating !== undefined || input.signals?.length ? { task: this.#taskRow(active, now) } : {}),
        ...(input.signals?.length ? { signals: [...input.signals] } : {}),
        ...(input.deleteSignals?.length ? { deleteSignals: [...input.deleteSignals] } : {}),
      }, active.generation);
      if (!ok) {
        active.rating = previousRating;
        active.lastActivityAt = previousActivity;
        if (store.failed) {
          active.observationComplete = false;
          this.#warnHistory();
        } else if (this.#observationTask === active) {
          this.#observationTask = undefined;
        }
      }
      return ok;
    } catch {
      active.rating = previousRating;
      active.lastActivityAt = previousActivity;
      this.#warnHistory();
      return false;
    }
  }
  #setOutcomeTaskRating(rating: "solved" | "failed" | "unknown"): boolean {
    const active = this.#observationTask;
    if (!active) return false;
    const store = this.#observations;
    if (!store || store.unavailable) return false;
    const previous = active.rating;
    active.rating = rating;
    const now = Date.now();
    active.lastActivityAt = Math.max(active.lastActivityAt, now);
    try {
      const ok = store.append({ task: this.#taskRow(active, now) }, active.generation);
      if (!ok) {
        active.rating = previous;
        if (store.failed) {
          active.observationComplete = false;
          this.#warnHistory();
        } else if (this.#observationTask === active) {
          this.#observationTask = undefined;
        }
      }
      return ok;
    } catch { active.rating = previous; this.#warnHistory(); return false; }
  }
  #latestUserEntry(session: AgentSession): string | null {
    const branch = session.sessionManager.getBranch();
    for (let index = branch.length - 1; index >= 0; index--) {
      const entry = branch[index]!;
      if (entry.type === "message" && entry.message.role === "user") return entry.id;
    }
    return null;
  }
  learningStatus(active: boolean): string {
    if (!active) return "Learning: off";
    const session = this.#session;
    if (!session || session.sessionManager.getSessionFile() === undefined) return "Learning: session only";
    if (!this.#observations && !this.#historyNotice && !existsSync(join(this.store.directory, "history.sqlite"))) return "Learning: session only";
    if (!this.#observations) {
      try { this.#observations = new ObservationStore(this.store.directory); }
      catch { return "Learning: unavailable"; }
    }
    const store = this.#observations;
    if (store.unavailable) return "Learning: unavailable";
    const noticeVersion = store.noticeVersion();
    if (noticeVersion === undefined) return "Learning: unavailable";
    const state = store.state();
    if (state.mode === "off") return "Learning: off";
    if (state.mode === "observe") return "Learning: observe";
    if (noticeVersion < OBSERVATION_NOTICE_VERSION && !this.#historyNotice) return "Learning: session only";
    return "Learning: on · local only · ranking unchanged";
  }
  #warnHistory(): void {
    if (this.#historyWarningShown || !this.#historyNotice) return;
    this.#historyWarningShown = true;
    try { this.#historyNotice(OBSERVATION_WARNING); } catch { /* Observation is optional. */ }
  }
  #historyStore(session: AgentSession): ObservationStore | undefined {
    if (session.sessionManager.getSessionFile() === undefined) return undefined;
    const path = join(this.store.directory, "history.sqlite");
    if (!this.#observations && !this.#historyNotice && !existsSync(path)) return undefined;
    if (!this.#observations) {
      try { this.#observations = new ObservationStore(this.store.directory); }
      catch { this.#warnHistory(); return undefined; }
    }
    const store = this.#observations;
    if (store.unavailable) { this.#warnHistory(); return undefined; }
    const noticeVersion = store.noticeVersion();
    if (noticeVersion === undefined) { this.#warnHistory(); return undefined; }
    const state = store.state();
    if (state.mode === "off") return undefined;
    if (noticeVersion < OBSERVATION_NOTICE_VERSION) {
      if (!this.#historyNotice) return undefined;
      try { this.#historyNotice(OBSERVATION_NOTICE); } catch { return undefined; }
      if (!store.markNoticeShown()) { this.#warnHistory(); return undefined; }
    }
    return store;
  }
  #attachObservation(observation: PendingObservation, session: AgentSession, intent: BranchIntent, need: CallNeeds,
    now: number, inputEntry: string | null, midTask: boolean): void {
    const current = this.#observationTask;
    const sameEntry = current?.inputEntry == null || inputEntry == null || current.inputEntry === inputEntry;
    const retargetSame = !need.retargeted || (current?.inputEntry != null && current.inputEntry === inputEntry);
    const same = current && current.sessionId === session.sessionId && current.intent === intent &&
      current.generation === observation.generation &&
      ((need.inherited && !need.retargeted) ||
        (current.taskTimestamp === need.task.timestamp && sameEntry && retargetSame));
    let active: ActiveObservationTask;
    if (same) {
      active = current;
      if (active.inputEntry == null && inputEntry != null) active.inputEntry = inputEntry;
      if (active.status === "ended") {
        active.status = "open";
        active.rating = "unknown";
        this.#outcomes.reopenTask(active.taskId);
      }
      active.status = "open";
      active.lastActivityAt = Math.max(active.lastActivityAt, now);
      active.preference = need.task.preference ?? active.preference;
    } else {
      active = {
        taskId: crypto.randomUUID(), sessionId: session.sessionId, intent, taskTimestamp: need.task.timestamp,
        inputEntry, startedAt: now, lastActivityAt: now, rootKind: need.task.kind, complexity: need.task.complexity,
        preference: need.task.preference, status: "open", rating: "unknown",
        observationComplete: !midTask, sequence: 0, generation: observation.generation,
      };
      this.#observationTask = active;
    }
    active.sequence++;
    this.#runObservationTaskId = active.taskId;
    observation.activeTask = active;
    observation.intent = intent;
    observation.taskId = active.taskId;
    observation.sequence = active.sequence;
    observation.task = {
      taskId: active.taskId, startedAt: active.startedAt, lastActivityAt: active.lastActivityAt,
      rootKind: active.rootKind, complexity: active.complexity, preference: active.preference,
      status: active.status, rating: active.rating, observationComplete: active.observationComplete,
    };
  }
  #recordJudgeAttempt(observation: PendingObservation, policy: Policy, session: AgentSession, outcome: "answered" | "uncertain"): void {
    if (!observation.taskId) return;
    const key = policy.classifier.approvedModel;
    const slash = key?.indexOf("/") ?? -1;
    if (!key || slash <= 0) return;
    const model = session.modelRegistry.find(key.slice(0, slash), key.slice(slash + 1));
    if (!model) return;
    const origin = modelOrigin(model.baseUrl);
    const candidate: Candidate = { key: modelKey(model), model,
      coverage: { pricing: "unknown", local: origin?.local ?? false, originHash: origin?.originHash ?? "" } };
    const ids = observation.store.identity(candidate);
    const providerBilling = policy.providers[model.provider]?.billing;
    const billingClass: BillingClass = providerBilling === "subscription" || providerBilling === "local" || providerBilling === "metered"
      ? providerBilling : "unknown";
    observation.attempts.push({
      callId: observation.callId, ordinal: ++observation.nextOrdinal, purpose: "judge",
      providerId: ids.provider, modelId: ids.model, billingClass,
      transport: outcome === "answered" ? "done" : "unknown",
      state: outcome === "answered" ? "settled" : "uncertain",
      expectedMicroUsd: 0,
      ...(outcome === "answered" ? { settledMicroUsd: 0 } : {}),
    });
  }
  #finishObservation(observation?: PendingObservation): void {
    if (!observation) return;
    try {
      const { store } = observation;
      const hasTask = !!(observation.taskId && observation.task && observation.phase && observation.effectiveKind &&
        observation.floor && observation.profile && observation.sequence);
      if (!hasTask && !observation.quotaSnapshots.length) return;
      if (hasTask) {
        if (this.#session !== observation.session || this.#intent !== observation.intent ||
            observation.session.sessionId !== observation.sessionId || !isAuto(observation.session.model)) return;
      } else if (this.#session !== observation.session || !isAuto(observation.session.model)) return;
      const quotaRows = observation.quotaSnapshots.flatMap(({ candidate, windows }) => store.quotaRows(candidate, windows));
      if (!hasTask) {
        if (!quotaRows.length) return;
        const ok = store.append({ quota: quotaRows }, observation.generation);
        if (!ok && store.failed) this.#warnHistory();
        return;
      }
      const active = observation.activeTask;
      if (active && (observation.blockedReason === "cancel" || observation.blockedReason === "partial")) {
        active.status = "interrupted";
      }
      const taskSnapshot = observation.task!;
      const task: ObservationTask = {
        taskId: taskSnapshot.taskId, startedAt: taskSnapshot.startedAt,
        lastActivityAt: Math.max(taskSnapshot.lastActivityAt, Date.now()),
        rootKind: taskSnapshot.rootKind, complexity: taskSnapshot.complexity,
        preference: active?.preference ?? taskSnapshot.preference,
        status: active?.status ?? taskSnapshot.status,
        rating: active?.rating ?? taskSnapshot.rating ?? "unknown",
        observationComplete: active?.observationComplete ?? taskSnapshot.observationComplete,
      };
      const decisionOf = (route?: Route) => {
        if (!route) return undefined;
        const ids = store.identity(route);
        return { key: ids.model, effort: route.effort, tier: route.tier };
      };
      const base = decisionOf(observation.base);
      const effective = decisionOf(observation.effective);
      const call: ObservationCall = {
        callId: observation.callId, taskId: task.taskId, sequence: observation.sequence!,
        phase: observation.phase!, effectiveKind: observation.effectiveKind!, floor: observation.floor!,
        profile: observation.profile!, pin: observation.pin ?? false, source: observation.source ?? "local",
        classificationMs: observation.classificationMs, quotaMs: observation.quotaMs, selectionMs: observation.selectionMs,
        totalMs: performance.now() - observation.startedAt,
        ...(base ? { base } : {}), ...(effective ? { effective } : {}),
        ...(observation.blockedReason || effective ? {} : { blockedReason: "other" as const }),
        ...(observation.blockedReason ? { blockedReason: observation.blockedReason } : {}),
        ...(observation.outputEstimate !== undefined ? { outputEstimate: observation.outputEstimate } : {}),
        observationComplete: active?.observationComplete ?? true,
      };
      const batch: ObservationBatch = { task, calls: [call],
        ...(observation.attempts.length ? { attempts: observation.attempts } : {}),
        ...(observation.signals.length ? { signals: observation.signals } : {}),
        ...(quotaRows.length ? { quota: quotaRows } : {}) };
      const ok = store.append(batch, observation.generation);
      if (!ok) {
        if (store.failed) {
          if (active) active.observationComplete = false;
          this.#warnHistory();
        } else if (active && this.#observationTask === active) {
          this.#observationTask = undefined;
        }
      } else if (active) {
        active.lastActivityAt = task.lastActivityAt;
      }
    } catch {
      if (observation.activeTask) observation.activeTask.observationComplete = false;
      this.#warnHistory();
    }
  }
  #closeObservationTask(session: AgentSession, interrupted = false): void {
    const active = this.#observationTask;
    if (!active || active.sessionId !== session.sessionId || this.#runObservationTaskId !== active.taskId) return;
    this.#runObservationTaskId = undefined;
    const store = this.#observations;
    if (!store || store.unavailable) return;
    active.status = interrupted || active.status === "interrupted" ? "interrupted" : "ended";
    active.lastActivityAt = Math.max(active.lastActivityAt, Date.now());
    try {
      const ok = store.append({ task: this.#taskRow(active) }, active.generation);
      if (!ok) {
        if (store.failed) {
          active.observationComplete = false;
          this.#warnHistory();
        } else if (this.#observationTask === active) {
          this.#observationTask = undefined;
        }
      }
    } catch { this.#warnHistory(); }
  }
  explain(): string { return this.#decision ?? "No active Auto decision yet."; }
  describeUsage(policy: Policy): string {
    const lines = [this.#quota.describe(policy)];
    for (const [provider, grant] of Object.entries(policy.providers)) {
      if (!grant.enabled || (!grant.budget && !policy.classifier.approvedModel?.startsWith(`${provider}/`))) continue;
      const ledger = this.#ledger ??= new UsageLedger(this.store.directory);
      const period = grant.budget?.period ?? "day";
      const totals = ledger.totals(provider, period);
      const limit = grant.budget?.maxRequests;
      const maximum = grant.budget?.maxUsd;
      const spend = maximum === undefined ? "" : ` · Local USD limit $${maximum}, reserve $${grant.budget!.reserveUsd}` +
        ` · Settled $${(totals.settled / 1e6).toFixed(6)}, reserved $${(totals.reserved / 1e6).toFixed(6)}, uncertain $${(totals.uncertain / 1e6).toFixed(6)}`;
      const main = grant.budget ? `main ${totals.requests - totals.judgments} (${totals.recovery} recovery), ` : "";
      lines.push(`${provider} · ${period} UTC · ${main}judge ${totals.judgments} · ${totals.unresolved} uncertain` +
        (limit ? ` · ${totals.requests}/${limit} requests, ${grant.budget?.reserveRecoveryRequests ?? 0} held for recovery` : "") + spend);
    }
    return lines.join("\n");
  }
  describeSelection() {
    return `Physical route: ${this.#physical ?? "None yet"} · Effort pin: ${this.#intent?.pin ?? "auto"}`;
  }
  invalidateContext() {
    if (this.#intent) this.#intent.selected = undefined;
    this.#heat = undefined;
  }

  async refreshUsage(): Promise<string> {
    const session = this.#session;
    if (!session) return "Quota is unavailable in this session.";
    if (this.#busy || this.#refreshing) return "Wait for the current Auto operation before refreshing quota.";
    this.#refreshing = true;
    try {
      const snapshot = this.store.read();
      if (cfgOffline.get(session.settings)) return `OMP is offline. Showing cached quota.\n${this.describeUsage(snapshot.policy)}`;
      const revision = session.settings.revision;
      const selectionRevision = this.#modelSelectionRevision;
      const sessionId = session.sessionId;
      const stillAllowed = () => this.#session === session && session.sessionId === sessionId && !this.#busy &&
        session.settings.revision === revision && this.store.read().revision === snapshot.revision;
      const ownsHistory = () => isAuto(session.model) && this.#modelSelectionRevision === selectionRevision && stillAllowed();
      const candidates = permittedCandidates(await allowedModels(session.modelRegistry, session.settings), snapshot.policy);
      const historyStore = ownsHistory() ? this.#historyStore(session) : undefined;
      const generation = historyStore?.state().generation;
      const snapshots: { candidate: Candidate; windows: readonly QuotaWindow[] }[] = [];
      const refreshed = await this.#quota.update(session, candidates, { refresh: true, stillAllowed,
        onSnapshot: historyStore && generation !== undefined ? (candidate, windows) => { snapshots.push({ candidate, windows }); } : undefined });
      if (historyStore && ownsHistory()) this.#appendQuotaSnapshots(snapshots, historyStore, generation);
      const heading = refreshed.updated ? "Quota refreshed." : refreshed.supported ? "No new quota reports. Showing cached quota." :
        "No approved endpoint reports quota in this session.";
      return `${heading}\n${this.describeUsage(this.store.read().policy)}`;
    } finally { this.#refreshing = false; }
  }
  #appendQuotaSnapshots(snapshots: readonly { candidate: Candidate; windows: readonly QuotaWindow[] }[],
    store: ObservationStore | undefined, generation: number | undefined): void {
    if (!snapshots.length || !store || generation === undefined) return;
    try {
      const state = store.state();
      if (state.mode === "off" || state.generation !== generation) return;
      const rows = snapshots.flatMap(({ candidate, windows }) => store.quotaRows(candidate, windows));
      if (!rows.length) return;
      const ok = store.append({ quota: rows }, generation);
      if (!ok && store.failed) this.#warnHistory();
    } catch { this.#warnHistory(); }
  }

  #branch(session: AgentSession) {
    const manager = session.sessionManager;
    const branch = manager.getBranch();
    let intent = this.#intent;
    const anchor = intent?.anchor;
    if (!intent || intent.session !== session.sessionId || (anchor != null && !branch.some(entry => entry.id === anchor))) {
      intent = restoreIntent(session.sessionId, branch);
      this.#intent = intent;
    }
    intent.anchor = manager.getLeafId();
    return { intent, branch };
  }
  setEffort(effort: EffortChoice | "auto"): void {
    if (!this.#session) return;
    const { intent, branch } = this.#branch(this.#session);
    intent.pin = effort;
    intent.levelEntry = branch.findLast(entry => entry.type === "thinking_level_change")?.id;
    if (isAuto(this.#session.model)) persistIntent(this.#session.sessionManager, intent);
  }
  #tokenize(model: Model): Tokenizer {
    let tokenizer = this.#tokenizers.get(model);
    if (!tokenizer) { tokenizer = new Tokenizer(model); this.#tokenizers.set(model, tokenizer); }
    return tokenizer;
  }
  #owns(session: AgentSession, options: SimpleStreamOptions): boolean {
    return this.#session === session && session.agentKind === "main" && isAuto(session.model) && !options.signal?.aborted &&
      session.sessionId === options.sessionId && options.cursorRole === "main" &&
      (!options.parentSessionId || options.parentSessionId === options.sessionId);
  }

  stream(model: Model, context: Context, options: SimpleStreamOptions = {}): AssistantMessageEventStream {
    const stream = new AssistantMessageEventStream();
    const stop = (why: string, partial?: AssistantMessage) => {
      if (this.#session && options.cursorRole === "main" && options.sessionId === this.#session.sessionId && isAuto(this.#session.model)) {
        this.#decision = why;
        this.#status?.("AUTO BLOCKED · /auto explain");
      }
      stream.push({ type: "error", reason: "aborted", error: {
        ...(partial ?? { role: "assistant", model: model.id, provider: model.provider, api: model.api,
          usage: emptyUsage, content: [], timestamp: Date.now() }), stopReason: "aborted", errorMessage: why,
      } });
    };
    const session = this.#session;
    if (!session || this.#busy || !this.#owns(session, options)) {
      stop("Auto only routes the selected model of the main conversation.");
      return stream;
    }
    this.#busy = true;
    void this.#run(session, model, context, options, stream, stop).catch(() => {
      stop("Auto could not verify the current route. Check /auto status or select a physical model.");
    }).finally(() => { this.#busy = false; });
    return stream;
  }

  async #run(session: AgentSession, alias: Model, context: Context, options: SimpleStreamOptions,
    output: AssistantMessageEventStream, stop: (why: string, partial?: AssistantMessage) => void): Promise<void> {
    let snapshot = this.store.read();
    let policy = snapshot.policy;
    const scope = async () => {
      const models = await allowedModels(session.modelRegistry, session.settings);
      if (!models.some(model => isAuto(model))) return [];
      return permittedCandidates(models.map(model => session.modelRegistry.fitContextWindow(model, session.settings)), policy);
    };
    let candidates = await scope();
    if (!this.#owns(session, options)) return stop("Auto request was cancelled or the model changed.");
    if (!candidates.length) return stop("No authorized route. Open /auto models or select a physical model.");
    const observationStarted = performance.now();
    const historyStore = this.#historyStore(session);
    const observation: PendingObservation | undefined = historyStore ? {
      store: historyStore, generation: historyStore.state().generation, session, sessionId: session.sessionId,
      callId: crypto.randomUUID(), startedAt: observationStarted, attempts: [], nextOrdinal: 0,
      quotaMs: 0, classificationMs: 0, selectionMs: 0, signals: [], quotaSnapshots: [],
    } : undefined;
    let rankingMs = 0;
    try {
    // Materialize new, covered catalog entries before they can be used. The
    // store's compare-and-swap never overwrites a concurrent retraction.
    const newModels = candidates.filter(candidate => policy.models[candidate.key]?.enabled === undefined);
    if (newModels.length) {
      const next = structuredClone(policy);
      for (const row of newModels) next.models[row.key] = { ...next.models[row.key], enabled: true };
      snapshot = this.store.save(snapshot, next);
      policy = snapshot.policy;
    }
    const settingsRevision = session.settings.revision;
    const quotaStarted = performance.now();
    await this.#quota.update(session, candidates, { signal: options.signal, stillAllowed: () =>
      this.#owns(session, options) && session.settings.revision === settingsRevision && this.store.read().revision === snapshot.revision,
      onSnapshot: observation ? (candidate, windows) => { observation.quotaSnapshots.push({ candidate, windows }); } : undefined });
    if (observation) observation.quotaMs = performance.now() - quotaStarted;
    if (!this.#owns(session, options)) {
      if (observation) observation.blockedReason = "cancel";
      return stop("Auto request was cancelled or the model changed.");
    }
    const { intent, branch } = this.#branch(session);
    const local = deriveCall(context, intent.task, session.messages);
    if (intent.restored && local.inherited && local.task.timestamp === intent.task?.timestamp) {
      local.floor = Math.max(local.floor, local.task.complexity, intent.lastFloor ?? 1) as typeof local.floor;
    }
    intent.restored = false;
    if (observation) {
      const inputEntry = this.#latestUserEntry(session);
      const objective = context.messages.findLastIndex(message =>
        message.role === "user" && (local.retargeted || message.timestamp === local.task.timestamp));
      const midTask = (objective >= 0 || intent.task?.timestamp === local.task.timestamp) &&
        context.messages.some((message, index) => index > objective &&
          (message.role === "toolResult" || message.role === "assistant"));
      this.#attachObservation(observation, session, intent, local, Date.now(), inputEntry, midTask);
      observation.phase = local.stage;
      observation.effectiveKind = local.kind;
      observation.floor = local.floor;
      observation.profile = policy.profile;
      observation.outputEstimate = Number.isFinite(local.task.expectedOutput) ? local.task.expectedOutput : undefined;
      observation.source = "local";
    }
    if ((local.repetitions ?? 0) >= 3) {
      if (observation) observation.blockedReason = "loop";
      return stop("Auto stopped a repeated tool loop. Review the previous result and give a new instruction.");
    }
    // Keep effort pins on the branch, but hold a physical route only within its task.
    if (intent.task?.timestamp !== local.task.timestamp) this.invalidateContext();
    const heat = this.#heat;
    if (heat && (heat.expires <= Date.now() || context.messages.length < heat.length ||
      policy.providers[heat.provider]?.originHash !== heat.origin ||
      session.modelRegistry.authStorage.credentials.list(heat.provider).filter(row => !row.disabledCause).length !== 1 ||
      !session.modelRegistry.authStorage.credentials.list(heat.provider).some(row => row.id === heat.credential && !row.disabledCause) ||
      prefixDigest(context, heat.length) !== heat.digest)) this.invalidateContext();
    intent.task = local.task;
    const judgeSnapshot = this.store.read();
    const leaf = session.sessionManager.getLeafId();
    const sameTurn = () => {
      if (this.#intent !== intent) return false;
      const current = session.sessionManager.getLeafEntry();
      if ((current?.id ?? null) === leaf) return true;
      // The SDK may persist this very prompt while resolving the judge's login.
      // Permit only that one append, not a queued prompt or another branch.
      const last = context.messages.at(-1);
      return current?.type === "message" && current.parentId === leaf && current.message.role === "user" &&
        last?.role === "user" && current.message.timestamp === last.timestamp;
    };
    const classificationStarted = performance.now();
    const assessment = await this.#advisor.advise({ session, context, need: local, snapshot: judgeSnapshot,
      ledger: () => this.#ledger ??= new UsageLedger(this.store.directory),
      stillAllowed: () => this.#owns(session, options) && session.settings.revision === settingsRevision &&
        sameTurn() && this.store.read().revision === judgeSnapshot.revision,
      signal: options.signal,
      onRequest: observation ? outcome => {
        try { this.#recordJudgeAttempt(observation, judgeSnapshot.policy, session, outcome); }
        catch {
          if (observation.activeTask) observation.activeTask.observationComplete = false;
          this.#warnHistory();
        }
      } : undefined,
    });
    if (observation) observation.classificationMs = performance.now() - classificationStarted;
    const advice = assessment?.source === "low-confidence" ? undefined : assessment;
    const needs = advice ? { ...local, floor: advice.floor, kind: advice.kind } : local;
    if (observation) {
      observation.phase = needs.stage;
      observation.effectiveKind = needs.kind;
      observation.floor = needs.floor;
      observation.source = assessment?.source === "low-confidence" ? "low-confidence" : advice?.source ?? "local";
    }
    const lastLevel = branch.findLast(entry => entry.type === "thinking_level_change");
    if (lastLevel && lastLevel.id !== intent.levelEntry) {
      const next = lastLevel.configured;
      if (next === "auto" || (typeof next === "string" && isEffort(next))) intent.pin = next;
      intent.levelEntry = lastLevel.id;
    }
    if (observation) observation.pin = intent.pin !== undefined && intent.pin !== "auto";
    if (!sameTurn() || !this.#owns(session, options)) {
      if (observation) observation.blockedReason = "cancel";
      return stop("Auto request was cancelled or the branch changed.");
    }
    intent.lastFloor = needs.floor;
    intent.stage = needs.stage;
    persistIntent(session.sessionManager, intent);
    const rejected = new Map<string, string>();
    let finalists: Route[] = [];
    let baseRoute: Route | undefined;
    let mainAttempts = 0;
    let lastFailureReason: string | undefined;
    const retry = cfgRetry.get(session.settings);
    const attempts = retry.enabled && retry.modelFallback ? Math.min(policy.routing.maxAttempts, 1 + retry.maxRetries) : 1;
    const visited = new Set<string>();
    let last: AssistantMessage | undefined;
    let blockedReason: string | undefined;
    let ranked: Route[] = [];
    let rankIndex = 0;
    let credentialRetry: CredentialRetry | undefined;
    const retriedCredentials = new Set<string>();
    for (let attempt = 0; attempt < attempts;) {
      if (!this.#owns(session, options)) {
        if (observation) observation.blockedReason = "cancel";
        return stop("Auto request was cancelled or the model changed.");
      }
      if (rankIndex === ranked.length) {
        policy = this.store.read().policy;
        candidates = await scope();
        const rankedAt = Date.now();
        const quotas = (candidate: Candidate) => {
          const decision = this.#quota.rank(session, candidate, policy.providers[candidate.model.provider]!, rankedAt);
          if (!decision.admitted) blockedReason ??= quotaBlock;
          return decision;
        };
        const started = performance.now();
        ranked = selectRoutes({ policy, context, need: needs, riskAssessed: advice?.riskAssessed,
          history: this.#history, contextCap: alias.contextWindow ?? undefined,
          reject: (key, reason) => rejected.set(key, reason),
          outputCap: Math.min(alias.maxTokens ?? Infinity, options.maxTokens ?? Infinity),
          candidates: candidates.filter(c => {
            if (policy.models[c.key]?.enabled !== true) return false;
            if (Math.max(this.#cooldowns.get(c.key) ?? 0, this.#cooldowns.get(`${c.model.provider}/`) ?? 0) <= rankedAt) return true;
            rejected.set(c.key, "cooldown");
            return false;
          }),
          quota: quotas, previous: intent.selected, skip: visited, pin: intent.pin === "auto" ? undefined : intent.pin,
          tokenizer: model => this.#tokenize(model),
        });
        rankingMs += performance.now() - started;
        if (!baseRoute && ranked[0]) baseRoute = ranked[0];
        if (observation && !observation.base && ranked[0]) observation.base = ranked[0];
        finalists = ranked;
        rankIndex = 0;
      }
      const next = ranked[rankIndex++];
      if (!next) break;
      const tried = await this.#attempt(session, alias, context, options, next, output, local.stage === "recover", credentialRetry, observation);
      visited.add(next.key);
      const retryKind = credentialRetry?.kind;
      credentialRetry = undefined;
      if (tried.kind === "skipped") {
        blockedReason ??= tried.reason;
        lastFailureReason ??= tried.reason === quotaBlock ? "quota"
          : tried.reason?.startsWith("Auto budget") ? "budget" : "authorization";
        if (observation) {
          observation.blockedReason ??= tried.reason === quotaBlock ? "quota"
            : tried.reason?.startsWith("Auto budget") ? "budget" : "authorization";
        }
        rejected.set(next.key, tried.reason ?? "account or authorization");
        if (retryKind === "refresh") {
          if (observation) observation.blockedReason = "credential";
          return stop("Auto stopped because the original sign-in could not be refreshed without switching accounts.", last);
        }
        if (retryKind === "sibling") {
          ranked = [];
          rankIndex = 0;
        }
        continue;
      }
      attempt++;
      mainAttempts++;
      ranked = [];
      rankIndex = 0;
      if (tried.kind === "done") {
        if (retryKind === "sibling") this.#cooldowns.delete(last?.errorModelScoped ? next.key : `${next.model.provider}/`);
        if (!this.#owns(session, options) || this.#intent !== intent) {
          if (observation) observation.blockedReason = "cancel";
          output.push(tried.event);
          return;
        }
        // Native empty-stop recovery starts a new inference. Preserve the usage,
        // but do not authorize an implicit second purchase for an empty answer.
        if (next.coverage.rate && tried.event.message.stopReason === "stop" &&
            !tried.event.message.content.some(block => block.type === "toolCall" || (block.type === "text" && block.text.trim()))) {
          if (observation) observation.blockedReason = "empty";
          return stop("Auto stopped after an empty paid response. Check /auto usage before trying again.", tried.event.message);
        }
        if (observation) {
          observation.effective = next;
          observation.blockedReason = undefined;
        }
        const read = tried.event.message.usage.cacheRead;
        this.#heat = undefined;
        if (read > 0 && tried.credential !== undefined) {
          this.#heat = { length: context.messages.length, digest: prefixDigest(context, context.messages.length),
            expires: Date.now() + (next.model.promptCache?.short ?? 300) * 1000, credential: tried.credential,
            provider: next.model.provider, origin: next.coverage.originHash };
        }
        intent.selected = { key: next.key, held: intent.selected?.key === next.key ? intent.selected.held + 1 : 0,
          effort: next.effort, hotTokens: this.#heat ? read : undefined };
        this.#physical = `${next.key} (${next.effort})`;
        const title = `${next.key} · ${next.effort} · ${needs.stage}`;
        const classification = advice
          ? `${advice.source === "cached" ? "Cached judge" : advice.source === "omp" ? "OMP auto thinking" : "Judge"}: ${advice.judge} · ${local.kind} ${local.floor} → ${needs.kind} ${needs.floor}${advice.local.length ? ` · Local: ${advice.local.join(", ")}` : ""}`
          : `Local classification: ${local.kind} ${local.floor}${assessment ? ` · Low confidence from ${assessment.judge}` : ""}`;
        const risk = local.task.risks ? `\nRisk: ${local.task.risks.join(", ")} · ${advice?.riskAssessed ? "assessed by judge" : "local signal"}` : "";
        const contextNote = local.inherited ? " · Continued task" : "";
        const failure = local.failure ? `\nFailed tool: ${local.failure}` : "";
        this.#decision = `${title} · Tier ${next.tier} for floor ${needs.floor} · ${next.quota.mode} quota\n${classification}${contextNote}${risk}${failure}`;
        const selected = finalists.filter(route => route === next || !rejected.has(route.key));
        this.#decision += `\n${explainRank(policy, needs, selected, rejected, rankingMs)}`;
        const main = observation?.attempts.filter(attempt => attempt.purpose === "main") ?? [];
        const base = baseRoute ?? observation?.base;
        if (mainAttempts > 1 || (base && (base.key !== next.key || base.effort !== next.effort))) {
          const failure = main.find(attempt => attempt.transport !== "done");
          this.#decision += `\nRecovery: first classified ${base ? `${base.key} (${base.effort})` : "unknown"} → delivered ${next.key} (${next.effort})` +
            ` · ${mainAttempts} main attempts · reason ${failure?.cause ?? lastFailureReason ?? "authorization"}`;
        }
        this.#status?.(`AUTO · ${title}`);
        if (observation && observation.taskId && observation.sequence) {
          this.#outcomes.deliver({
            session, callId: observation.callId, taskId: observation.taskId, sequence: observation.sequence,
            generation: observation.generation, modelKey: next.key, effort: next.effort, tier: next.tier,
            assistant: tried.event.message,
            base: observation.base ? { key: observation.base.key, effort: observation.base.effort, tier: observation.base.tier } : undefined,
            effective: { key: next.key, effort: next.effort, tier: next.tier },
            mainAttempts: observation.attempts.filter(attempt => attempt.purpose === "main").length,
            preference: local.task.preference, sink: observation.signals,
          });
        }
        output.push(tried.event);
        return;
      }
      last = tried.message;
      rejected.set(next.key, last.errorStatus ? `HTTP ${last.errorStatus}` : "provider error");
      lastFailureReason = last.errorStatus === undefined ? "provider"
        : classifyFailure(last.errorStatus, last.errorMessage ?? "");
      if (tried.committed || options.signal?.aborted) {
        if (observation) observation.blockedReason = options.signal?.aborted ? "cancel" : "partial";
        return stop("Auto stopped after a partial response. Review the last tool result before continuing.", last);
      }
      const status = last.errorStatus;
      if (status === 401) {
        if (tried.shouldRetry !== false && tried.credentialRetry?.kind === "refresh" && !retriedCredentials.has(next.key) &&
            retry.fallbackOn !== "usage-limit" && attempt < attempts) {
          retriedCredentials.add(next.key);
          credentialRetry = tried.credentialRetry;
          ranked = [next];
          continue;
        }
        if (observation) observation.blockedReason = "credential";
        return stop("Auto stopped after a rejected sign-in. Check the original account before continuing.", last);
      }
      const billing = isBillingCapUsageLimit(status, last.errorMessage);
      const accountCap = tried.credentialRetry?.kind === "sibling";
      const quota = status === 402 || billing || accountCap || (status === 429 && parseRateLimitReason(last.errorMessage ?? "") === "QUOTA_EXHAUSTED");
      const recoverable = tried.shouldRetry !== false && (status !== 403 || accountCap) &&
        (quota || (status !== undefined && [429, 500, 502, 503, 504].includes(status)));
      if (!recoverable || (retry.fallbackOn === "usage-limit" && !quota) || (retry.fallbackOn === "except-usage-limit" && quota)) {
        if (observation) observation.blockedReason = "provider";
        return stop("Auto stopped after a provider error. Review /auto status before continuing.", last);
      }
      const delay = billing ? 6 * 3_600_000 : quota ? 30 * 60_000 : 30_000;
      const retryAfter = tried.retryAfter ?? extractProviderRetryHint(next.model.provider, last.errorMessage, next.model.baseUrl);
      const cooldownKey = (quota || status === 429) && !last.errorModelScoped ? `${next.model.provider}/` : next.key;
      this.#cooldowns.set(cooldownKey, Date.now() + (billing ? Math.max(delay, retryAfter ?? 0) : retryAfter ?? delay));
      if (accountCap && !retriedCredentials.has(next.key) && attempt < attempts) {
        retriedCredentials.add(next.key);
        credentialRetry = tried.credentialRetry;
        ranked = [next];
      }
    }
    const exclusions = [...rejected.values()];
    const contextOnly = exclusions.length > 0 && exclusions.every(value => value === "context");
    const quotaOnly = exclusions.length > 0 && exclusions.every(value => value === "quota or reserve");
    const reason = blockedReason ?? (quotaOnly ? quotaBlock : contextOnly
      ? "No model fits this context. Run /compact or enable a larger model."
      : "No authorized route remains. Open /auto models or select a physical model.");
    if (observation) {
      const cause: BlockingReason = contextOnly ? "context"
        : quotaOnly || blockedReason === quotaBlock || lastFailureReason === "quota" ? "quota"
          : blockedReason?.startsWith("Auto budget") || lastFailureReason === "budget" ? "budget"
            : lastFailureReason ? "provider" : "authorization";
      observation.blockedReason ??= cause;
    }
    stop(`${reason}\n${explainRank(policy, needs, [], rejected, rankingMs)}`, last);
    } finally {
      if (observation) {
        observation.selectionMs = rankingMs;
        this.#finishObservation(observation);
      }
    }
  }

  async #attempt(session: AgentSession, alias: Model, context: Context, options: SimpleStreamOptions, route: Route,
    output: AssistantMessageEventStream, recovering: boolean, retry?: CredentialRetry,
    observation?: PendingObservation): Promise<{ kind: "skipped"; reason?: string } |
      { kind: "done"; credential?: number; event: Extract<Parameters<AssistantMessageEventStream["push"]>[0], { type: "done" }> } | AttemptError> {
    const { model, key } = route;
    try { this.#assertDispatchModel?.(model); } catch { return { kind: "skipped" }; }
    const registry = session.modelRegistry;
    const auth = registry.authStorage;
    const sessionId = session.sessionId;
    const settingsRevision = session.settings.revision;
    const scope = await allowedModels(registry, session.settings);
    const snapshot = this.store.read();
    const provider = snapshot.policy.providers[model.provider];
    const admitted = permittedCandidates(scope, snapshot.policy).find(candidate =>
      candidate.key === key && candidate.model.api === model.api && candidate.model.baseUrl === model.baseUrl &&
      (candidate.model.requestModelId ?? candidate.model.id) === (model.requestModelId ?? model.id));
    if (!provider || !admitted || !scope.some(isAuto) || !this.#owns(session, options)) return { kind: "skipped" };
    const rate = admitted.coverage.rate;
    if (rate?.fingerprint !== route.coverage.rate?.fingerprint || (rate && (provider.billing !== "metered" && !provider.allowOverage))) {
      return { kind: "skipped" };
    }
    // Keep OMP's credential cascade, overrides and same-account 401 recovery.
    // accountIds is a preference, not an authorization boundary: verify the
    // actual row below, and never write an automatic choice as a user's pin.
    const stillAllowed = () => this.#owns(session, options) && session.sessionId === sessionId &&
      this.store.read().revision === snapshot.revision && session.settings.revision === settingsRevision;
    const pin = () => auth.sessions.sticky?.(model.provider, sessionId);
    const resolve = async (preferred?: number) => {
      const target = preferred === undefined ? undefined : auth.credentials.list(model.provider).find(item => item.id === preferred);
      const accountId = target?.credential.type === "oauth" ? target.credential.accountId : undefined;
      if (preferred !== undefined && (!accountId || target?.disabledCause || !auth.sessions.permits(model.provider, sessionId, preferred))) return;
      const resolver = accountId ? createApiKeyResolver({
        authStorage: auth,
        getApiKeyWithCredentialForProvider: (name, id, request) => auth.keys.getWithCredential(name, id, {
          ...request, accountIds: [accountId], recordAffinity: false, signal: options.signal,
        }),
      }, model.provider, { sessionId, baseUrl: model.baseUrl, modelId: model.id }) : registry.resolver(model, sessionId);
      let selected: ApiKeyResolution;
      try {
        selected = retry ? await retry.resolve() : await resolver({ lastChance: false, error: undefined, signal: options.signal });
      } catch { return; }
      if (preferred !== undefined && (idOf(selected) !== preferred || !resolvedApiKeyBearer(selected))) return;
      return { selected, resolver, accountId };
    };
    const preferred = retry ? undefined : route.quota.credentialId;
    const pinned = preferred !== undefined && pin()?.explicit;
    let resolved = await resolve(preferred);
    let reserve = provider;
    // Resolution has not bought an inference or touched the stream. Exhaust
    // eligible rows once, never a user pin or a post-response auth retry.
    if (!resolved && preferred !== undefined && !pinned) {
      const failed = new Set([preferred]);
      if (provider.reserveMode === "soft") reserve = { ...provider, reserveMode: "strict", reservePct: 0 };
      while (!resolved && stillAllowed()) {
        const sibling = this.#quota.rank(session, admitted, reserve, Date.now(), failed);
        if (!sibling.admitted || sibling.credentialId === undefined) break;
        failed.add(sibling.credentialId);
        resolved = await resolve(sibling.credentialId);
        if (resolved) route.quota = sibling;
      }
    }
    if (!resolved) return { kind: "skipped" };
    const { selected, resolver, accountId } = resolved;
    const credentialId = idOf(selected);
    if (retry && (credentialId === undefined || (credentialId === retry.credentialId) !== (retry.kind === "refresh"))) return { kind: "skipped" };
    const bearer = resolvedApiKeyBearer(selected);
    if (provider.billing !== "local" && !bearer) return { kind: "skipped" };
    const findCredential = () => credentialId === undefined ? undefined : auth.credentials.list(model.provider).find(item => item.id === credentialId);
    const row = findCredential();
    const planRate = admitted.coverage.planRate;
    if ((planRate && row?.credential.type !== "oauth") || (retry && !row) || row?.disabledCause ||
        (provider.billing === "subscription" && !provider.hardCapConfirmed &&
        (!row || (row.credential.type !== "oauth" && row.credential.source !== "login")))) return { kind: "skipped" };
    const blocked = () => {
      const sticky = pin();
      if (sticky?.explicit && sticky.credentialId !== credentialId) return true;
      if (credentialId === undefined) return false;
      if (!auth.sessions.permits(model.provider, sessionId, credentialId)) return true;
      const active = findCredential();
      if (!active || active.disabledCause || (planRate && active.credential.type !== "oauth")) return true;
      if (accountId && (active.credential.type !== "oauth" || active.credential.accountId !== accountId ||
          (admitted.model.accountAccess && !Object.hasOwn(admitted.model.accountAccess, accountId)))) return true;
      return auth.limits.credentialBlocks(model.provider, sessionId, model.id).some(block =>
        block.credentialId === credentialId && (block.blockedUntilMs ?? 0) > Date.now());
    };
    if (blocked()) return { kind: "skipped" };
    const effectiveQuota = () => {
      const current = findCredential()?.credential;
      return quotaFor(this.#quota.windows(admitted), { provider: model.provider, modelId: model.id,
        accountId: current?.type === "oauth" ? current.accountId : undefined }, Date.now(), reserve);
    };
    if (!effectiveQuota().admitted) return { kind: "skipped", reason: quotaBlock };
    const recheck = () => {
      if (!stillAllowed() || blocked() || !effectiveQuota().admitted) {
        throw new Error("Auto authorization changed before dispatch.");
      }
    };
    try { recheck(); } catch { return { kind: "skipped" }; }
    let usedCredential = false;
    const safeResolver: ApiKeyResolver = request => {
      recheck();
      if (request.error !== undefined || request.lastChance) throw new Error("Auto owns retries for this inference.");
      usedCredential = credentialId !== undefined;
      return selected;
    };
    const maxTokens = Math.min(route.outputLimit, alias.maxTokens ?? Infinity, model.maxTokens ?? 0,
      options.maxTokens ?? Infinity, snapshot.policy.routing.outputTokenCap ?? Infinity);
    if (rate && !provider.budget?.maxUsd) return { kind: "skipped" };
    let lease: string | undefined;
    if (provider.budget) {
      this.#ledger ??= new UsageLedger(this.store.directory);
      lease = this.#ledger.reserve({ provider: model.provider, budget: provider.budget,
        kind: this.#intent!.task!.kind, now: Date.now(), maxUsd: rate ? rateBound(rate, maxTokens) : 0, purpose: recovering ? "recovery" : "routing" });
      if (!lease) return { kind: "skipped", reason: "Auto budget exhausted. Review the provider limits in /auto models." };
    }
    let start: Extract<Parameters<AssistantMessageEventStream["push"]>[0], { type: "start" }> | undefined;
    let committed = false;
    let partial: AssistantMessage | undefined;
    let terminal: AssistantMessage | undefined;
    let retryAfter: number | undefined;
    let shouldRetry: boolean | undefined;
    let matchingResponse = false;
    let payloadReady = false;
    let httpAttempted = false;
    let physicalSent = false;
    let httpStatus: number | undefined;
    const fetch = options.fetch ?? globalThis.fetch;
    let firstMs: number | undefined;
    let sentAt = performance.now();
    let discarded = false;
    let succeeded = false;
    const origin = new URL(model.baseUrl).origin;
    const attemptAbort = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, attemptAbort.signal]) : attemptAbort.signal;
    try {
      recheck();
      // OMP adds Claude's thinking budget to options.maxTokens, up to the
      // model ceiling. Cap that ceiling for this call, never the shared catalog.
      const dispatchModel = model.api === "anthropic-messages" && maxTokens < (model.maxTokens ?? 0)
        ? { ...model, maxTokens } : model;
      const source = await this.#dispatch!(dispatchModel, { ...context, messages: route.messages }, {
        signal, sessionId, cursorRole: "main", maxTokens, toolChoice: options.toolChoice,
        apiKey: safeResolver, maxHttpAttempts: 1, maxRetryDelayMs: 0, preferWebsockets: false, deltaTunnel: false,
        ...(planRate || rate ? { serviceTier: "default" } : {}),
        fetch: async (target, init) => {
          recheck();
          const url = new URL(target instanceof Request ? target.url : target);
          if (!payloadReady || httpAttempted || url.origin !== origin || url.username || url.password) {
            const error = new Error("Auto rejected a probe, implicit retry or unapproved destination.");
            attemptAbort.abort(error);
            throw error;
          }
          const paid = rate ? await verifyMeteredRequest(target, init, model.id, maxTokens) : undefined;
          recheck();
          if (httpAttempted) throw new Error("Auto rejected a concurrent request.");
          httpAttempted = true;
          physicalSent = true;
          sentAt = performance.now();
          const response = paid ? await fetch(paid) : await fetch(target, { ...init, redirect: "error" });
          httpStatus = response.status;
          matchingResponse = usedCredential;
          retryAfter = getRetryAfterMsFromHeaders(response.headers);
          shouldRetry = getShouldRetryFromHeaders(response.headers);
          return response;
        },
        ...(route.effort === "off" && model.reasoning ? { disableReasoning: true } : {}),
        reasoning: route.effort === "off" || route.effort === "native" ? undefined : toEffort[route.effort],
        onPayload: async (payload, physical, signal) => {
          recheck();
          const replacement = await options.onPayload?.(payload, physical, signal);
          recheck();
          payloadReady = true;
          return replacement;
        },
        onResponse: async (response, physical, signal) => {
          matchingResponse = response.credentialId === undefined ? usedCredential : response.credentialId === credentialId;
          retryAfter = getRetryAfterMsFromHeaders(response.headers) ?? retryAfter;
          shouldRetry = getShouldRetryFromHeaders(response.headers) ?? shouldRetry;
          await options.onResponse?.(response, physical, signal);
        },
        onProviderRetry: options.onProviderRetry,
        onDiscardedAttempt: (...args) => { discarded = true; return options.onDiscardedAttempt?.(...args); },
      });
      for await (const event of source) {
        physicalSent = true;
        if (event.type === "error") {
          terminal = event.error;
          const failed = httpStatus !== undefined && httpStatus >= 400 && httpStatus !== event.error.errorStatus
            ? { ...event.error, errorStatus: httpStatus } : event.error;
          const surfaced = committed || failed.content.length > 0;
          let credentialRetry: CredentialRetry | undefined;
          if (!surfaced && shouldRetry !== false && matchingResponse && row && bearer && credentialId !== undefined) {
            if (!retry && failed.errorStatus === 401 && row.credential.type === "oauth") {
              credentialRetry = { kind: "refresh", credentialId, resolve: async () => {
                recheck();
                const updated = await resolver({ lastChance: false, error: new ProviderHttpError("Rejected sign-in", 401),
                  previousKey: bearer, signal: options.signal });
                return resolvedApiKeyBearer(updated) !== bearer ? updated : undefined;
              } };
            }
            const failureText = failed.errorMessage ?? "";
            if ((failed.errorStatus === 429 || failed.errorStatus === 403) &&
                /\b(?:this|your) account\b/i.test(failureText) &&
                !/\b(?:organization|org|team|workspace|project|tenant)\b/i.test(failureText) &&
                isAccountScopedCapText(failureText) && !isBillingCapUsageLimit(failed.errorStatus, failureText)) {
              credentialRetry = { kind: "sibling", credentialId, resolve: async () => {
                recheck();
                if (!auth.credentials.list(model.provider).some(other => other.id !== credentialId && !other.disabledCause &&
                  auth.sessions.permits(model.provider, sessionId, other.id))) return;
                const deadline = AbortSignal.timeout(300);
                const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
                const ended = Promise.withResolvers<undefined>();
                const cancel = () => ended.resolve(undefined);
                signal.addEventListener("abort", cancel, { once: true });
                try {
                  signal.throwIfAborted();
                  const blocked = await Promise.race([ended.promise,
                    auth.limits.markReached(model.provider, sessionId, {
                      baseUrl: model.baseUrl, modelId: model.id, credentialId, modelScoped: failed.errorModelScoped,
                      retryAfterMs: retryAfter ?? extractProviderRetryHint(model.provider, failed.errorMessage, model.baseUrl),
                      providerTimed: retryAfter !== undefined, signal,
                    }),
                  ]);
                  if (!blocked?.switched) return;
                  // markReached blocks the failed account, which is now expected.
                  if (!this.#owns(session, options) || this.store.read().revision !== snapshot.revision ||
                      session.settings.revision !== settingsRevision) return;
                  return registry.resolver(model, sessionId)({ lastChance: false, error: undefined, signal: options.signal });
                } finally { signal.removeEventListener("abort", cancel); }
              } };
            }
          }
          return { kind: "error", message: failed, committed: surfaced, retryAfter, shouldRetry, credentialRetry };
        }
        if (event.type === "start" && event.partial.content.length === 0) { start = event; continue; }
        committed = true;
        if (start) { output.push(start); start = undefined; }
        if (event.type === "done") {
          terminal = event.message;
          succeeded = true;
          return { kind: "done", event, credential: credentialId };
        }
        if (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") {
          firstMs ??= performance.now() - sentAt;
        }
        if ("partial" in event) partial = event.partial;
        output.push(event);
      }
    } catch { /* An unknown exit is non-replayable; do not emit provider exception text. */ }
    finally {
      if (!options.signal?.aborted && (httpAttempted || terminal)) {
        this.#history.record(route, route.effort, succeeded, firstMs, terminal?.usage.output, performance.now() - sentAt);
      }
      let settlementState: AttemptState = "unknown";
      let settledMicroUsd: number | undefined;
      if (lease) {
        const usd = rate ? (succeeded && terminal && !discarded ? observedCharge(rate, terminal, maxTokens) : undefined)
          : terminal ? 0 : undefined;
        const outcome = rate && !httpAttempted ? { state: "released" as const }
          : usd === undefined ? { state: "uncertain" as const } : { state: "settled" as const, usd };
        this.#ledger?.settle(lease, outcome);
        if (outcome.state === "settled") {
          settlementState = "settled";
          settledMicroUsd = Math.ceil(outcome.usd * 1_000_000);
        } else settlementState = outcome.state;
      } else {
        settlementState = admitted.coverage.local || provider.billing === "local" ? "local"
          : provider.billing === "subscription" && !rate ? "included"
            : admitted.coverage.pricing === "included" || admitted.coverage.pricing === "free" ? "included" : "unknown";
      }
      if (observation && physicalSent) {
        try {
          const transport: AttemptTransport = succeeded ? "done" : options.signal?.aborted ? "abort"
            : committed || (partial?.content.length ?? 0) > 0 ? "partial" : terminal ? "error" : "unknown";
          const status = terminal?.errorStatus;
          const message = terminal?.errorMessage ?? "";
          const cause: AttemptCause | undefined = succeeded ? undefined
            : options.signal?.aborted ? "cancel" : classifyFailure(status, message);
          const stopReason: AttemptStop | undefined = succeeded && terminal
            ? terminal.stopReason === "stop" || terminal.stopReason === "length" || terminal.stopReason === "toolUse"
              ? terminal.stopReason : "other"
            : undefined;
          const token = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
          const inputTokens = token(terminal?.usage.input);
          const outputTokens = token(terminal?.usage.output);
          const cacheReadTokens = token(terminal?.usage.cacheRead);
          const cacheWriteTokens = token(terminal?.usage.cacheWrite);
          const expectedMicroUsd = rate && Number.isFinite(route.expectedUsd)
            ? Math.ceil(route.expectedUsd * 1_000_000) : lease ? 0 : undefined;
          const billingClass: BillingClass = admitted.coverage.local || provider.billing === "local" ? "local"
            : provider.billing === "subscription" || provider.billing === "metered" ? provider.billing : "unknown";
          const ids = observation.store.identity(route);
          observation.attempts.push({
            callId: observation.callId, ordinal: ++observation.nextOrdinal, purpose: "main",
            providerId: ids.provider, modelId: ids.model, effort: route.effort, billingClass, transport,
            ...(cause ? { cause } : {}), ...(stopReason ? { stopReason } : {}),
            ...(firstMs !== undefined ? { firstDeltaMs: firstMs } : {}),
            totalMs: performance.now() - sentAt,
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
            ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
            ...(expectedMicroUsd !== undefined ? { expectedMicroUsd } : {}),
            ...(settledMicroUsd !== undefined ? { settledMicroUsd } : {}),
            state: settlementState, committed, discarded,
          });
        } catch {
          if (observation.activeTask) observation.activeTask.observationComplete = false;
          this.#warnHistory();
        }
      }
    }
    return { kind: "error", committed: true, message: partial ?? {
      role: "assistant", model: model.id, provider: model.provider, api: model.api, content: [], usage: emptyUsage,
      timestamp: Date.now(), stopReason: "error", errorMessage: "The transport stopped without a terminal event.",
    } };
  }
}
