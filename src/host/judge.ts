import { resolvedApiKeyBearer } from "@oh-my-pi/pi-ai/auth-retry";
import { createNativeJudge, isJudgmentApi } from "@oh-my-pi/pi-ai/judgment/native";
import type { ChoiceAnswer, ChoiceQuestion } from "@oh-my-pi/pi-ai/judgment/types";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Context, FetchImpl, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgNoJudge, cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { taskKinds, type Policy, type TaskKind } from "../core/policy";
import type { CallNeeds, Tier } from "../core/decision";
import { taskRisks } from "../core/risk";
import type { PolicySnapshot } from "../runtime/policy-store";
import type { UsageLedger } from "../runtime/ledger";
import { modelKey, modelOrigin } from "./catalog";

const difficulties = ["simple", "standard", "complex", "critical"] as const;
const reasoning = ["low", "medium", "high", "deep"] as const;
function question(ask: string, labels: readonly string[]): ChoiceQuestion {
  return {
    type: "choice",
    instructions: ask,
    criteria: Object.fromEntries([...labels, "uncertain"].map(label => [label, null])),
  };
}

const questions = {
  difficulty: question("Next action: simple chat/edits; standard code/tests/API/local refactor; complex debug/concurrency/design; critical security/destruction. Labels are hints.", difficulties),
  kind: question("Deliverable: code includes implementation with tests; test alone verifies; edit is mechanical; architecture redesigns. Prefer supplied kind if unclear.", taskKinds),
  reasoning: question("Low chat/edits; medium code/tests; high debug/design; deep critical.", reasoning),
};

const riskQuestions = {
  difficulty: question("Complex: enforcing or testing isolation, nonmutation, exactly-once effects, ordering, shared cancellation, atomicity or concurrency. Standard: reports only. Critical: security/destruction.", difficulties),
  kind: question("Implementing guarantees is code, even alongside edits. Tests alone: test. Actual failure diagnosis: debug.", taskKinds),
  reasoning: question("High for enforcing or testing invariants; medium for reports; deep for security/destruction.", reasoning),
};

const stencilChat = modelOrigin("https://cloud.stencil.so/v1")!;
export function judgeDestination(model: Model, policy: Policy) {
  const grant = policy.providers[model.provider];
  if (!isJudgmentApi(model.api) || !grant?.enabled || !grant.hardCapConfirmed || grant.billing !== "subscription" ||
      grant.allowOverage || grant.budget?.maxUsd !== undefined || grant.reserveMode === "strict" || policy.models[modelKey(model)]?.enabled === false) return;
  const origin = modelOrigin(model.baseUrl);
  if (!origin) return;
  if (model.provider === "stencil") {
    // OMP publishes Pass chat under /v1, but System One appends /v1/systemone to the root.
    // The provider grant covers the plan; classifier consent still pins the exact judge and root.
    const bundled = getBundledModel(model.provider, model.id);
    if (model.api !== "stencil-systemone" || bundled?.api !== model.api || model.baseUrl !== bundled.baseUrl ||
        (model.requestModelId ?? model.id) !== (bundled.requestModelId ?? bundled.id) ||
        (grant.originHash !== stencilChat.originHash && grant.originHash !== origin.originHash)) return;
  } else if (grant.originHash !== origin.originHash) return;
  return { origin, grant };
}

// A malformed response invalidates the judgment. A valid abstention (null) affects only this axis.
function choice(answer: ChoiceAnswer | undefined, rubric: ChoiceQuestion): string | null | undefined {
  if (!answer || answer.type !== "choice" || typeof answer.choice !== "string" || !Object.hasOwn(rubric.criteria, answer.choice) ||
    !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1 || !answer.probabilities) return;
  let sum = 0;
  for (const [label, probability] of Object.entries(answer.probabilities)) {
    if (!Object.hasOwn(rubric.criteria, label) || !Number.isFinite(probability) || probability < 0 || probability > 1) return;
    if (probability > (answer.probabilities[answer.choice] ?? -1)) return;
    sum += probability;
  }
  if (Math.abs(sum - 1) > .01) return;
  return answer.choice !== "uncertain" && answer.confidence >= .65 ? answer.choice : null;
}

// Emit only canonical labels, never a substring copied from a private identifier.
const keywords = new Map<string, string>();
for (const group of [
  "review revisa revisar", "implement implementa implementar build", "design diseña diseño", "debug depura depurar",
  "configuration settings configuración ajustes", "label etiqueta heading title título",
  "test prueba pruebas", "fix corrige arregla", "edit edita", "verify verifica", "architecture arquitectura",
  "documentation documentación", "migration migración", "concurrency concurrencia", "regression regresión",
  "security seguridad", "refactor refactoring refactoriza refactorizar refactorización", "typing tipado", "formatting formato", "typo errata",
  "api apis endpoint endpoints", "contract contracts contrato contratos", "validation validación", "preserve keep unchanged conserva mantén",
  "replace reemplaza sustituye", "test tests", "interface interfaz",
  "rename renombra", "distributed distribuido distribuida", "consistency consistencia", "atomicity atomicidad",
  "deadlock interbloqueo", "rollback", "transaction transacción", "race carrera",
]) {
  const words = group.split(" ");
  for (const word of words) keywords.set(word, words[0]!);
}

interface Excerpt { keywords: string; riskCount: number }
function redactedExcerpt(context: Context, session: AgentSession, need: CallNeeds): Excerpt | undefined {
  const isSource = (message: AgentMessage): message is UserMessage =>
    message.role === "user" && message.timestamp === need.task.timestamp;
  const projected = context.messages.findLast(isSource);
  if (!projected) return;
  // Provider projections can prepend a system reminder containing the cwd.
  // Read only the corresponding original user message, not those additions.
  const message = session.messages.findLast(isSource) ?? projected;
  if (message.synthetic || message.parentIrc || message.providerPayload || message.attribution === "agent") return;
  // OMP usually represents a typed prompt as a single text block. Never join
  // attachments, projected files, or multiple parts into a classifier input.
  const content = message.content;
  const text = typeof content === "string" ? content : content.length === 1 && content[0]?.type === "text" ? content[0].text : undefined;
  if (!text || /[\\`/]|-----BEGIN |https?:|<[^>]+>/.test(text)) return;
  // InteractiveMode also supplies richText for ordinary keyboard input. Never
  // flatten editor atoms or accept an expanded version of what was typed.
  if (message.richText && (message.richText.length !== 1 || message.richText[0] !== text)) return;
  const sample = text.slice(0, 512);
  // Re-derive from the permitted sample only: the local signal can use a longer
  // prompt or survive a continuation, neither of which grants disclosure.
  const labels = new Set<string>();
  if (need.task.risks) {
    for (const risk of taskRisks(sample) ?? []) {
      if (need.task.risks.includes(risk)) labels.add(risk);
    }
  }
  const riskCount = labels.size;
  for (const [word] of sample.toLowerCase().matchAll(/[\p{L}\p{M}\p{N}_]+/gu)) {
    const label = keywords.get(word);
    if (label) labels.add(label);
  }
  return labels.size ? { keywords: [...labels].join(" "), riskCount } : undefined;
}

type Axis = "difficulty" | "reasoning" | "task type";
type Advice = {
  floor: Tier; kind: TaskKind; judge: string; source: "judge" | "cached" | "omp"; riskAssessed: boolean;
  local: readonly Axis[];
};
type Assessment = Advice | { source: "low-confidence"; judge: string };
interface AdvisorInput {
  session: AgentSession;
  need: CallNeeds;
  context: Context;
  snapshot: PolicySnapshot;
  ledger: () => UsageLedger;
  stillAllowed: () => boolean;
  signal?: AbortSignal;
  onRequest?: (outcome: "answered" | "uncertain") => void;
}
// OMP classifies before appending the user message. A resolved level alone
// can be provisional or left over from an earlier turn, not a Jev verdict.
function autoThinkingAdvice(session: AgentSession, need: CallNeeds, model: Model): Assessment | undefined {
  if (need.inherited || need.stage !== "intake") return;
  const branch = session.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type === "reset_boundary" || entry.type === "model_change") return;
    if (entry.type === "message") {
      if (entry.message.role !== "user" || entry.message.timestamp !== need.task.timestamp) return;
      continue;
    }
    if (entry.type !== "model_usage" || entry.purpose !== "auto-thinking") continue;
    if (entry.provider !== model.provider || entry.model !== model.id || entry.api !== model.api || entry.stopReason !== "stop") return;
    const level = entry.judgment?.answers.level;
    if (!Array.isArray(level) || level.length !== 2 || level[0] !== session.autoResolvedThinkingLevel()) return;
    const judge = modelKey(model);
    if (!Number.isFinite(level[1]) || level[1] < .65 || level[1] > 1) return { source: "low-confidence", judge };
    const floor = level[0] === "max" || level[0] === "xhigh" ? 4 : level[0] === "high" ? 3 : level[0] === "medium" ? 2 : 1;
    return { source: "omp", judge, floor: Math.max(need.floor, floor) as Tier, kind: need.kind,
      local: ["difficulty", "task type"], riskAssessed: false };
  }
}

export class NativeAdvisor {
  #last: { task: number; signature: string; at: number; slot: string; floor: Tier; kind: TaskKind; stage: string; vision: boolean; critical: boolean } | undefined;
  #cache = new Map<string, { expires: number; advice: Advice }>();
  #pending: string | undefined;
  #failures = 0;
  #blockedUntil = 0;
  #fetch: FetchImpl;
  #now: () => number;

  constructor(transport: FetchImpl = globalThis.fetch, now: () => number = Date.now) {
    this.#fetch = transport;
    this.#now = now;
  }

  async advise(input: AdvisorInput): Promise<Assessment | undefined> {
    const { session, context, snapshot, need, signal } = input;
    const cfg = snapshot.policy.classifier;
    const now = this.#now();
    if (need.stage === "environment" || !cfg.approvedModel || cfg.selector === "local" || !cfg.maxCallsPerHour || now < this.#blockedUntil ||
        cfgNoJudge.get(session.settings) || cfgOffline.get(session.settings) || signal?.aborted) return;
    // A standalone spelling correction has no ambiguous deliverable. Never
    // use this shortcut for compound prompts, follow-ups or a failed edit.
    if (need.stage === "intake" && need.floor === 1 && need.kind === "edit" && !need.inherited && !need.task.risks && !need.vision) {
      const current = session.messages.findLast(m => m.role === "user" && m.timestamp === need.task.timestamp)
        ?? context.messages.findLast(m => m.role === "user" && m.timestamp === need.task.timestamp);
      if (current?.role === "user") {
        const text = typeof current.content === "string" ? current.content :
          current.content.length === 1 && current.content[0]?.type === "text" ? current.content[0].text : "";
        if (/^(?:fix (?:a |the )?typos?|corrige (?:una |la )?errata)[.!]?$/i.test(text.trim())) return;
      }
    }
    const pool = roleCandidatePool("judge", session.settings, session.modelRegistry);
    const model = cfg.selector === "@judge" ? resolveRoleChain("judge", session.settings, pool)[0]?.model
      : pool.find(model => modelKey(model) === cfg.selector);
    if (!model || modelKey(model) !== cfg.approvedModel || modelKey(model).startsWith("omp-auto-model/")) return;
    const destination = judgeDestination(model, snapshot.policy);
    if (!destination || destination.origin.originHash !== cfg.originHash) return;
    const { origin, grant } = destination;
    const signature = JSON.stringify([need.stage, need.kind, need.floor, need.vision, need.task.critical]);
    const last = this.#last;
    const slot = `${session.sessionId}:${modelKey(model)}:${origin.originHash}`;
    const freshTask = last?.task !== need.task.timestamp || last.slot !== slot;
    // A follow-up may reuse an authorized decision, never submit the earlier
    // prompt's keywords as a new task (including after a restart or branch).
    if (freshTask && need.inherited) return;
    const redacted = cfg.allowExcerpt ? redactedExcerpt(context, session, need) : undefined;
    const excerpt = freshTask ? redacted : undefined;
    const cacheKey = new Bun.CryptoHasher("sha256").update(snapshot.revision ?? "").update(JSON.stringify([slot, need.task.timestamp, signature, redacted])).digest("hex");
    const cached = this.#cache.get(cacheKey);
    if (cached && cached.expires > now) {
      this.#cache.delete(cacheKey); this.#cache.set(cacheKey, cached);
      return { ...cached.advice, source: "cached" };
    }
    if (!freshTask && last) {
      if (last.signature === signature || now - last.at < cfg.reclassifyCooldownMs) return;
      const major = last.vision !== need.vision || last.critical !== need.task.critical ||
        (last.stage === "recover") !== (need.stage === "recover") || Math.abs(last.floor - need.floor) >= 2;
      if (!major && (last.kind === need.kind && last.floor === need.floor || this.#pending !== signature)) { this.#pending = signature; return; }
    }
    this.#pending = undefined;
    this.#last = { task: need.task.timestamp, signature, at: now, slot, floor: need.floor, kind: need.kind,
      stage: need.stage, vision: need.vision, critical: need.task.critical };
    if (freshTask && session.configuredThinkingLevel() === "auto") {
      const assessment = autoThinkingAdvice(session, need, model);
      if (assessment?.source === "omp") this.#remember(cacheKey, assessment);
      return assessment;
    }
    return this.#ask(input, model, signature, cacheKey, excerpt, grant.budget);
  }

  #remember(key: string, advice: Advice) {
    if (this.#cache.size >= 64) this.#cache.delete(this.#cache.keys().next().value!);
    this.#cache.set(key, { expires: this.#now() + 600_000, advice });
  }

  async #ask(input: AdvisorInput, model: Model,
    signature: string, key: string, excerpt: Excerpt | undefined, budget: Policy["providers"][string]["budget"]): Promise<Assessment | undefined> {
    const { session, snapshot, need } = input;
    const cfg = snapshot.policy.classifier;
    const abort = new AbortController();
    const timeout = AbortSignal.timeout(cfg.timeoutMs);
    const signal = AbortSignal.any(input.signal ? [input.signal, timeout, abort.signal] : [timeout, abort.signal]);
    const ended = Promise.withResolvers<never>();
    const cancel = () => ended.reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    let lease: string | undefined;
    let ledger: UsageLedger | undefined;
    let sent = false;
    let answered = false;
    try {
      if (!input.stillAllowed() || signal.aborted) return;
      ledger = input.ledger();
      lease = ledger.reserve({ provider: model.provider, budget: budget ?? { period: "day", reserveUsd: 0, reserveFor: [] },
        now: this.#now(), kind: need.kind, maxUsd: 0, purpose: "classification", classifierPerHour: cfg.maxCallsPerHour });
      if (!lease) return;
      const request = async () => {
        const registry = session.modelRegistry;
        const resolved = await registry.resolver(model, session.sessionId)({ signal, error: undefined, lastChance: false });
        const apiKey = resolvedApiKeyBearer(resolved);
        const credentialId = typeof resolved === "object" ? resolved.credentialId : undefined;
        const permitted = () => {
          if (credentialId === undefined) return model.provider !== "stencil";
          if (!registry.authStorage.sessions.permits(model.provider, session.sessionId, credentialId)) return false;
          if (model.provider !== "stencil") return true;
          const row = registry.authStorage.credentials.list(model.provider).find(item => item.id === credentialId);
          return row?.credential.type === "oauth" && !row.disabledCause;
        };
        if (!apiKey || signal.aborted || !permitted()) return;
        const headers = await registry.resolveModelHeaders(model, signal);
        const base = new URL(model.baseUrl);
        const fetch: FetchImpl = async (target, options) => {
          const url = new URL(typeof target === "string" || target instanceof URL ? target : target.url);
          if (sent || signal.aborted || !input.stillAllowed() || !permitted() || url.origin !== base.origin || url.username || url.password ||
              (model.provider === "stencil" && url.href !== "https://cloud.stencil.so/v1/systemone")) {
            abort.abort();
            throw new Error("Judgment transport is outside the authorized request.");
          }
          sent = true;
          const response = await this.#fetch(target, { ...options, signal, redirect: "error" });
          if (response.status === 429) abort.abort();
          return response;
        };
        const judge = createNativeJudge(model, { apiKey, headers, fetch });
        return judge.judge({ questions: excerpt?.riskCount ? riskQuestions : questions, state: {
          stage: need.stage, estimatedComplexity: need.floor, kind: need.kind, needsVision: need.vision,
          ...(excerpt ? { excerpt: excerpt.keywords } : {}),
        } }, { signal });
      };
      const result = await Promise.race([request(), ended.promise]);
      if (!result || !input.stillAllowed() || signal.aborted || result.gatewayRoute || this.#last?.signature !== signature ||
          result.model !== (model.requestModelId ?? model.id)) return;
      this.#failures = 0;
      answered = true;
      const difficultyLabel = choice(result.answers.difficulty, questions.difficulty);
      const reasoningLabel = choice(result.answers.reasoning, questions.reasoning);
      const category = choice(result.answers.kind, questions.kind);
      if (difficultyLabel === undefined || reasoningLabel === undefined || category === undefined) return;
      const kind = need.task.critical ? undefined : taskKinds.find(label => label === category);
      if (!difficultyLabel && !reasoningLabel && !kind) return { source: "low-confidence", judge: modelKey(model) };

      // Either reliable estimate can raise the floor. A partial judgment
      // cannot dismiss the local precaution for a detected risk.
      const local: Axis[] = [];
      if (!difficultyLabel) local.push("difficulty");
      if (!reasoningLabel) local.push("reasoning");
      if (!kind) local.push("task type");
      const difficulty = difficultyLabel ? difficulties.findIndex(label => label === difficultyLabel) + 1 : need.floor;
      const depth = reasoningLabel ? reasoning.findIndex(label => label === reasoningLabel) + 1 : need.floor;
      const advice: Advice = {
        floor: Math.max(need.floor, difficulty, depth) as Tier, kind: kind ?? need.kind, local,
        judge: modelKey(model), source: "judge",
        riskAssessed: !local.length && !!excerpt?.riskCount && excerpt.riskCount === need.task.risks?.length,
      };
      this.#remember(key, advice);
      return advice;
    } catch {
      if (++this.#failures >= 2) { this.#failures = 0; this.#blockedUntil = this.#now() + 60_000; }
    } finally {
      signal.removeEventListener("abort", cancel);
      if (lease) ledger?.settle(lease, !sent ? { state: "released" } : answered ? { state: "settled", usd: 0 } : { state: "uncertain" });
      if (sent) {
        try { input.onRequest?.(answered ? "answered" : "uncertain"); } catch { /* Observation is optional. */ }
      }
    }
  }
}
