import { outputFitHeadway } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { normalizeMessagesForProvider } from "@oh-my-pi/pi-agent-core/agent-loop";
import { capability, type Assessment } from "./capabilities";
import type { RouteHistory } from "./history";
import { getSupportedStandardEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { canTurnThinkingOff } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import type { AssistantMessage, Context, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { MESSAGE_FRAMING_TOKENS, OUTPUT_FIT_HEADWAY_TOKENS, fitOutputTokensToContextWindow } from "@oh-my-pi/pi-agent-core/output-budget";
import { repeatedTool } from "./tool-loop";
import { taskRisks, type TaskRisk } from "./risk";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import { efforts, type EffortChoice, type Policy, type TaskKind } from "./policy";
import type { Candidate } from "../host/catalog";
import type { QuotaDecision } from "./quota";

export type Tier = 1 | 2 | 3 | 4;
export interface TaskState {
  timestamp: number;
  kind: TaskKind;
  complexity: Tier;
  critical: boolean;
  expectedOutput?: number;
  preference?: "speed" | "quality";
  risks?: readonly TaskRisk[];
}
export interface CallNeeds {
  task: TaskState;
  stage: "intake" | "explore" | "implement" | "recover" | "environment" | "verify" | "finish";
  kind: TaskKind;
  floor: Tier;
  vision: boolean;
  requiresTools: boolean;
  failure?: "environment" | "invocation" | "verification" | "tool";
  inherited?: boolean;
  retargeted?: boolean;
  repetitions?: number;
}

const continuation = /^(?:(?:ok|okay|yes|sí|si|perfecto|de acuerdo|please)[\s,.!?]+)?(?:ok|okay|yes|sí|si|contin[uú]a|sigue(?: adelante)?|continue|go on|keep going|fix it|hazlo|adelante|proceed)(?:[\s,.!?]+(?:please|por favor))?[\s,.!?]*$/i;
const sameWork = /^(?:(?:now|ahora),?\s+)?(?:(?:(?:do |apply |repeat )?the same|do that|same) (?:for|to|on|with)|(?:haz|repite|aplica) lo mismo (?:para|a|en|con))\s+[^,;!?\n]{1,120}[.!]?$/i;
const changeOfPlan = /\.\s|\b(?:but|instead|only|except|pero|solo|solamente|excepto|en vez de|sin cambiar)\b/i;
const routine = /\b(?:typo|rename|format|lint|errata|ortograf[ií]a|renombra)\b/i;
const wording = /\b(?:change|edit|update|replace|cambia|edita|actualiza|reemplaza) (?:only |solo )?(?:(?:the|la|el) )?(?:label|heading|title|etiqueta|t[ií]tulo)\b/i;
const additionalWork = /\b(?:and|then|also|y|adem[aá]s) (?:add|añade|prevent|ensure|evita|garantiza)\b/i;
const critical = /\b(?:security|credential|credentials|authentication|permission|irreversible|destructive|seguridad|credenciales|permisos)\b/i;
const architecture = /\b(?:architecture|design|migration|arquitectura|diseñ[oa]|migraci[oó]n)\b/i;
const refactor = /\b(?:refactor(?:ing|iza|izar|izaci[oó]n)?)\b/i;
const preserve = /\b(?:preserve|keep|unchanged|without changing|mant[eé]n|conserva|sin cambiar|sin modificar)\b/i;
const debug = /\b(?:debug|race|regression|depura|regresi[oó]n)\b/i;
const failure = /\b(?:failure|falla)\b/i;
const diagnosis = /\b(?:fix|repair|diagnose|investigate|intermittent|unexpected|production|build failure|corrige|repara|diagnostica|investiga|intermitente|inesperad[ao]|producci[oó]n)\b/i;
const errorReport = /\berror\b/i;
const errorSyntax = /\bthrow\s+(?:new\s+)?error\b|\berror\s*\(|\{\s*error\s*:/gi;
const feature = /\b(?:implementa?|build|desarrolla)\b/i;
const revision = /\b(?:replace|reemplaza|sustituye|actualiza|update)\b/i;
const safeguard = /^(?:prevent|avoid|isolate|ensure|evita|a[ií]sla|garantiza)\b/i;
const apiContract = /\b(?:api|endpoints?|contratos?|contracts?)\b/i;
const testsOnly = /\b(?:verify|verifica|(?:write|run|add)\s+(?:(?:unit|integration|executable)\s+)?tests|(?:escribe|ejecuta|añade)\s+pruebas)\b/i;
const code = /\b(?:add|edit|fix|test|change|añade|corrige|prueba|cambia)\b/i;
const verification = /^(?:test|check|verify)$/;

// Only strong execution diagnostics qualify. ENOENT on a source file or a
// timeout can be a project defect, not evidence that the runner is missing.
const environmentError = /^(?:error:\s*)?(?:spawn(?:Sync)? \S+ ENOENT\b|(?:EACCES|ENOSPC|EROFS|EMFILE|EAI_AGAIN|ENETUNREACH)\b|(?:(?:\S*sh|env):\s*(?:(?:line )?\d+:\s*)?)?\S+: command not found\b|(?:\S*sh):\s*(?:\d+:\s*)?\S+: not found\b)/i;
const invocationError = /^(?:error:\s*)?(?:validation failed for tool\b|invalid arguments for tool\b|tool \S+ not found\b|auto skipped a repeated tool call\b)/i;
const projectError = /^(?:AssertionError\b|(?:\S+\(\d+,\d+\):\s*)?error TS\d+:|FAIL\s+\S+)/im;

export function toolFailure(message: Pick<ToolResultMessage, "content" | "toolName">): NonNullable<CallNeeds["failure"]> {
  const block = message.content.find(part => part.type === "text");
  const text = block?.text.slice(0, 1024).trimStart() ?? "";
  if (invocationError.test(text)) return "invocation";
  if (environmentError.test(text)) return "environment";
  return verification.test(message.toolName) || projectError.test(text) ? "verification" : "tool";
}

function predictOutput(text: string) {
  const tokens = /\b(\d{3,7})\s+(?:output tokens|tokens(?: de salida)?)\b/i.exec(text);
  if (tokens) return Number(tokens[1]);
  if (/\b(?:complete|full|entire|complet[oa]s?|[ií]ntegr[oa]s?)\b/i.test(text) &&
      /\b(?:implementation|implementaci[oó]n|source|code|c[oó]digo|files?|archivos?|m[oó]dulos?|modules?|project|proyecto)\b/i.test(text)) {
    return /\b(?:tests?|pruebas|files|archivos|modules|m[oó]dulos|project|proyecto)\b/i.test(text) ? 8192 : 4096;
  }
}

function taskFrom(text: string, timestamp: number): TaskState {
  if (critical.test(text)) return { timestamp, kind: "security", complexity: 4, critical: true };
  const restructuring = refactor.test(text);
  if (architecture.test(text) || (restructuring && !preserve.test(text))) return { timestamp, kind: "architecture", complexity: 3, critical: false };
  const functional = restructuring || feature.test(text);
  const implementing = functional || revision.test(text);
  const testing = !implementing && testsOnly.test(text);
  // Failure handling can be a requirement, not evidence that the program failed.
  if (debug.test(text) || (failure.test(text) && (!(implementing || testing) || diagnosis.test(text)))) {
    return { timestamp, kind: "debug", complexity: 3, critical: false };
  }
  if (testing) return { timestamp, kind: "test", complexity: 2, critical: false };
  const contract = apiContract.test(text);
  // Only ignore error syntax in specifications; a bug report may quote the same constructor.
  if (errorReport.test(text) && ((!implementing && !contract) || errorReport.test(text.replace(errorSyntax, "")))) {
    return { timestamp, kind: "debug", complexity: 3, critical: false };
  }
  if (!functional && (routine.test(text) || wording.test(text)) && !additionalWork.test(text)) {
    return { timestamp, kind: "edit", complexity: 1, critical: false };
  }
  if (implementing || code.test(text) || contract || additionalWork.test(text)) return { timestamp, kind: "code", complexity: 2, critical: false };
  return { timestamp, kind: text.length < 72 ? "chat" : "code", complexity: text.length < 72 ? 1 : 2, critical: false };
}

export function deriveCall(context: Context, previous?: TaskState, originals?: readonly AgentMessage[]): CallNeeds {
  let task = previous;
  let cursor = originals?.length ?? 0;
  let vision = false;
  let requiresTools = (context.tools?.length ?? 0) > 0;
  let toolTurns = 0;
  let writes = 0;
  let reads = 0;
  let tests = 0;
  let failures = 0;
  let recentProgress = 0;
  let failureKind: CallNeeds["failure"];
  let inherited = false;
  let newTarget = false;
  let taskBoundary = false;
  let truncated = false;
  let newerUser = false;
  for (let index = context.messages.length - 1; index >= 0; index--) {
    const message = context.messages[index]!;
    if (message.role === "user") {
      if (typeof message.content !== "string") vision ||= message.content.some(block => block.type === "image");
      if (taskBoundary) continue;
      // OMP adds reminders (including the working directory) to the wire prompt.
      // Match the native turn for intent, keeping projected images/tools for eligibility.
      let content = message.content;
      while (originals && cursor > 0) {
        const original = originals[--cursor]!;
        if (original.role === "user" && original.timestamp === message.timestamp) {
          content = original.content;
          break;
        }
      }
      const text = typeof content === "string" ? content.slice(0, 8192)
        : content.filter(block => block.type === "text").map(block => block.text.slice(0, 8192)).join(" ").slice(0, 8192);
      const prompt = text.trim();
      if (continuation.test(prompt)) {
        inherited = true;
        newerUser = true;
        continue;
      }
      // A new target inherits the nearest substantive instruction, not the
      // previous target's failed checks, truncation or completed verification.
      if (sameWork.test(prompt) && !changeOfPlan.test(prompt) && !critical.test(prompt) &&
          !architecture.test(prompt) && !debug.test(prompt) && !feature.test(prompt) && !testsOnly.test(prompt) &&
          !routine.test(prompt) && !wording.test(prompt) && !additionalWork.test(prompt)) {
        inherited = true;
        if (!newerUser) newTarget = true;
        newerUser = true;
        continue;
      }
      newerUser = true;
      if (!task || task.timestamp !== message.timestamp || (newTarget && task.expectedOutput === Infinity)) {
        task = taskFrom(text, message.timestamp);
        task.expectedOutput = predictOutput(text);
        if (/\b(?:prioritize (?:speed|latency)|prioriza (?:la )?(?:rapidez|velocidad))\b/i.test(prompt)) task.preference = "speed";
        else if (/\b(?:prioritize (?:quality|accuracy)|prioriza (?:la )?(?:calidad|precisi[oó]n))\b/i.test(prompt)) task.preference = "quality";
        if (task.kind === "code" || task.kind === "test" || (task.kind === "chat" && safeguard.test(prompt))) {
          task.risks = taskRisks(text);
          if (task.risks && task.kind === "chat") { task.kind = "code"; task.complexity = 2; }
        }
      }
      taskBoundary = true;
    } else if (message.role === "assistant") {
      if (!taskBoundary && !newTarget && !toolTurns && message.stopReason === "length") truncated = true;
      toolTurns++;
      if (message.content.some(block => block.type === "toolCall")) requiresTools = true;
    } else if (message.role === "toolResult") {
      requiresTools = true;
      vision ||= message.content.some(block => block.type === "image");
      if (toolTurns >= 3 || taskBoundary || newTarget) continue;
      if (message.isError) {
        // Scanning newest first: progress can resolve an older failure, never a newer one.
        if (recentProgress >= 2 || tests > 0) continue;
        const cause = toolFailure(message);
        failureKind ??= cause;
        if (cause === failureKind) failures++;
      } else {
        recentProgress++;
        if (/^(?:write|edit|patch|apply_patch)$/.test(message.toolName)) writes++;
        else if (/^(?:read|grep|find|glob)$/.test(message.toolName)) reads++;
        else if (verification.test(message.toolName)) tests++;
      }
    }
  }
  task ??= { timestamp: 0, kind: "code", complexity: 2, critical: false };
  if (truncated) task = { ...task, expectedOutput: Infinity };
  const repetitions = repeatedTool(context.messages);
  let floor = task.complexity;
  let stage: CallNeeds["stage"] = "intake";
  let kind = task.kind;
  if (failureKind === "environment") {
    stage = "environment";
  } else if (failures || repetitions >= 2) {
    stage = "recover";
    kind = "debug";
    floor = failures >= 2 ? Math.min(4, Math.max(3, floor + 1)) as Tier : Math.max(2, floor) as Tier;
  } else if (tests >= 2 && !task.critical) {
    stage = "finish";
    floor = 1;
  } else if (tests > 0 || (writes > 0 && recentProgress >= 2)) {
    stage = tests ? "verify" : "implement";
    floor = task.critical ? 4 : 2;
  } else if (reads > 0) stage = "explore";
  if (vision && floor === 1) { floor = 2; kind = "vision"; }
  return { task, stage, kind, floor, vision, requiresTools, failure: failureKind, inherited,
    ...(newTarget ? { retargeted: true } : {}), repetitions };
}

export interface Route extends Candidate {
  messages: Context["messages"];
  effort: EffortChoice | "native";
  tier: Tier;
  score: number;
  quota: QuotaDecision;
  outputFit: number;
  outputLimit: number;
  assessment: Assessment;
  dimensions: number[];
  expectedUsd: number;
  retained?: "margin" | "hold";
}
export interface SelectionState { key: string; held: number; hotTokens?: number; effort?: Route["effort"] }
const weights: Record<Exclude<Policy["profile"], "custom">, readonly number[]> = {
  auto: [10, 18, 18, 13, 18, 8, 3, 8, 4], quality: [30, 21, 7, 3, 3, 6, 6, 12, 12],
  fast: [12, 15, 9, 5, 33, 12, 3, 7, 4], economy: [10, 17, 18, 28, 4, 10, 3, 6, 4],
  "subscription-first": [12, 15, 33, 9, 5, 8, 5, 9, 4],
};

interface SelectionInput {
  policy: Policy; context: Context; need: CallNeeds; candidates: readonly Candidate[];
  quota: (candidate: Candidate) => QuotaDecision; pin?: EffortChoice; previous?: SelectionState;
  tokenizer: (model: Model) => Tokenizer; skip?: ReadonlySet<string>; outputCap?: number; contextCap?: number;
  riskAssessed?: boolean;
  history?: RouteHistory;
  reject?: (key: string, reason: string) => void;
}

export function routingWeights(policy: Policy, task: TaskState) {
  const values = policy.profile === "custom" ? policy.customWeights! : weights[policy.profile];
  if (!task.preference) return values;
  return values.map((value, i) => value * ((task.preference === "speed" ? i === 4 : i === 7 || i === 8) ? 1.5 : 1));
}

// Wire syntax belongs to its issuer. A completed batch can travel as
// canonical calls plus their original results, never as new tool requests.
function toolHistory(messages: Context["messages"]) {
  const batches: { index: number; source: AssistantMessage; portable?: AssistantMessage }[] = [];
  for (const [index, source] of messages.entries()) {
    if (source.role !== "assistant" || !source.content.some(b => b.type === "toolCall" &&
        (b.thoughtSignature || b.rawBlock || b.customWireName || b.providerMetadata))) continue;
    const pending = new Map<string, string>();
    let safe = true;
    for (const call of source.content) {
      if (call.type !== "toolCall") continue;
      if (!call.id || pending.has(call.id) || call.providerMetadata) safe = false;
      pending.set(call.id, call.name);
    }
    for (let i = index + 1; i < messages.length; i++) {
      const result = messages[i]!;
      if (result.role !== "toolResult") break;
      if (result.providerMetadata || pending.get(result.toolCallId) !== result.toolName) safe = false;
      pending.delete(result.toolCallId);
    }
    if (!safe || pending.size) {
      batches.push({ index, source });
      continue;
    }
    const { providerPayload, ...message } = source;
    const content = source.content.map(block => {
      if (block.type !== "toolCall") return block;
      const { thoughtSignature, rawBlock, customWireName, namespace, ...call } = block;
      return call;
    });
    batches.push({ index, source, portable: { ...message, content } });
  }
  return (model: Model) => {
    let projected = messages;
    for (const { index, source, portable } of batches) {
      if (source.provider === model.provider && source.api === model.api && source.model === model.id) continue;
      if (!portable) return;
      if (projected === messages) projected = messages.slice();
      projected[index] = portable;
    }
    return normalizeMessagesForProvider(projected, model);
  };
}

export type ContextLimits = Map<Model, { tokens: number; room: number; output: number; messages: Context["messages"] } | null>;

// Measurements belong to one immutable inference. Never trust a previous
// provider's usage anchor as the token count of a different projection.
export function measureContext(input: SelectionInput): ContextLimits {
  const { context } = input;
  const framing = [...(context.systemPrompt ?? [])];
  for (const tools of [context.tools, context.inactiveTools, context.supersededTools]) {
    // Shadow observes lazy tool schemas before the SDK materializes them.
    // Never call a tool's schema factory to simulate an inference.
    for (const tool of tools ?? []) framing.push(tool.name, tool.description, JSON.stringify(tool.parameters) ?? "");
  }
  const history = toolHistory(context.messages);
  const limits: ContextLimits = new Map();
  for (const { model } of input.candidates) {
    if (!model.contextWindow || !model.maxTokens || limits.has(model)) continue;
    const window = Math.min(input.contextCap ?? Infinity, input.policy.routing.contextWindowCap ?? Infinity, model.contextWindow);
    const cap = Math.min(model.maxTokens, input.outputCap ?? Infinity, input.policy.routing.outputTokenCap ?? Infinity);
    const messages = history(model);
    if (!messages) { limits.set(model, null); continue; }
    const tokenizer = input.tokenizer(model);
    const local = tokenizer.countMessages(messages) + (framing.length ? tokenizer.countTokens(framing) : 0);
    const tokens = local + Math.ceil(local / 10) + messages.length * MESSAGE_FRAMING_TOKENS;
    const room = window - tokens - (outputFitHeadway(model) ?? OUTPUT_FIT_HEADWAY_TOKENS);
    const fitted = fitOutputTokensToContextWindow(model, messages === context.messages ? context : { ...context, messages }, cap, tokenizer);
    const output = Math.min(room, cap, fitted.maxTokens ?? cap);
    if (Number.isSafeInteger(output) && output > 0) limits.set(model, { tokens, room, output, messages });
  }
  return limits;
}

export function selectRoutes(input: SelectionInput, limits = measureContext(input)): Route[] {
  const { policy, need, previous } = input;
  const result: Route[] = [];
  const weight = routingWeights(policy, need.task);
  const divisor = weight.reduce((sum, value) => sum + value, 0);
  // When the judge cannot see the risk, prefer more reasoning without excluding
  // a smaller pool. A confident judgment on the signal sets the actual floor.
  const precaution = !!need.task.risks && !input.riskAssessed && need.floor < 3 &&
    need.stage !== "finish" && need.stage !== "recover" && need.stage !== "environment";
  const target = need.floor === 1 && need.kind === "chat" && !need.requiresTools ? 0
    : Math.min(efforts.indexOf(policy.routing.maxEffort), need.floor + 1 + Number(need.stage === "recover" || precaution));
  const minimum = need.floor >= 4 ? 4 : need.floor >= 3 ? 3 : 0;
  const minimumOutput = Math.min(1024 * 2 ** (need.floor - 1), input.outputCap ?? Infinity, policy.routing.outputTokenCap ?? Infinity);
  for (const candidate of input.candidates) {
    const { model, key } = candidate;
    if (input.skip?.has(key)) { input.reject?.(key, "already attempted"); continue; }
    const configured = policy.models[key];
    const provider = policy.providers[model.provider]!;
    if (need.vision && (!model.input.includes("image") || candidate.coverage.rate)) { input.reject?.(key, "vision"); continue; }
    if (need.requiresTools && model.supportsTools === false) { input.reject?.(key, "tools"); continue; }
    const fit = limits.get(model);
    if (fit === null) { input.reject?.(key, "nonportable tool batch"); continue; }
    if (!fit || fit.output < minimumOutput) { input.reject?.(key, "context"); continue; }
    if (model.omitMaxOutputTokens && (policy.routing.outputTokenCap !== undefined || (input.outputCap ?? Infinity) < (model.maxTokens ?? 0))) {
      input.reject?.(key, "unenforceable output limit"); continue;
    }
    const quota = input.quota(candidate);
    if (!quota.admitted) { input.reject?.(key, "quota or reserve"); continue; }
    const expected = need.task.expectedOutput;
    const outputFit = expected ? Math.min(expected, fit.output) : 0;
    const ceiling = Math.min(efforts.indexOf(policy.routing.maxEffort), efforts.indexOf(configured?.maxEffort ?? "max"));
    const levels: readonly (EffortChoice | "native")[] = !model.reasoning ? ["off"]
      : model.thinking?.unverified || model.thinking?.dialectUnverified ? ["native"]
        : [...(canTurnThinkingOff(model) ? ["off" as const] : []), ...getSupportedStandardEfforts(model)];
    let best: Route | undefined;
    for (const effort of levels.length ? levels : ["native" as const]) {
      const index = effort === "native" ? minimum === 0 ? target : -1 : efforts.indexOf(effort);
      if (index < minimum || index > ceiling || (input.pin !== undefined && effort !== input.pin)) continue;
      const assessment = capability(model, effort, configured?.tier);
      const { tier } = assessment;
      if (tier < need.floor) continue;
      const sample = input.history?.sample(candidate, effort);
      const tps = sample?.tps ?? (Number.isFinite(model.tps) && model.tps! > 0 ? model.tps : undefined);
      const predicted = Math.min(fit.output, Math.ceil(minimumOutput * (1 + index / 6)));
      const latency = (sample?.ttftMs ?? 1000) + (tps ? predicted * 1000 / tps : 0);
      const speed = configured?.speed ?? (sample?.ttftMs || tps ? 1 / (1 + latency / 2000) : .5);
      const specialties = configured?.specialties ?? assessment.specialties;
      const specialty = !specialties?.length ? .5 : specialties.includes(need.kind) ? 1 : .25;
      const same = previous?.key === key && (!previous.effort || previous.effort === effort);
      const hot = same ? Math.min(previous.hotTokens ?? 0, fit.tokens) : 0;
      const cache = same ? .5 + .5 * hot / Math.max(1, fit.tokens) : 0;
      const rates = candidate.coverage.rate;
      const expectedUsd = rates ? ((fit.tokens - hot) * rates.input + hot * rates.cacheRead + predicted * rates.output) / 1e6 : 0;
      const price = 1 / (1 + expectedUsd / .01);
      const effortScore = effort === "native" ? .35 : Math.max(0, 1 - Math.abs(index - target) / 4 - (index < target ? .15 : 0));
      const dimensions = [policy.profile === "quality" ? .85 + .05 * (tier - need.floor) : 1, effortScore,
        Math.min(1, quota.score * provider.priority), price, speed, cache, Math.min(1, fit.room / (2 * minimumOutput)), sample?.reliability ?? .8, specialty];
      const score = dimensions.reduce((sum, value, i) => sum + value * weight[i]!, 0) / divisor;
      if (!best || score > best.score) best = { ...candidate, effort, tier, score, quota, outputFit, outputLimit: fit.output,
        assessment, expectedUsd, dimensions, messages: fit.messages };
    }
    if (best) result.push(best);
    else input.reject?.(key, "capability or effort");
  }
  // A larger model cannot supply an absent executable or repair a full disk.
  const stronger = precaution || (need.stage === "recover" &&
    (need.failure === "verification" || need.failure === "invocation" || (need.repetitions ?? 0) >= 2));
  const group = (route: Route) => {
    const plan = policy.profile === "subscription-first"
      ? ["subscription", "local", "metered"].indexOf(policy.providers[route.model.provider]!.billing) : 0;
    return plan * 2 + Number(stronger && route.tier < 3);
  };
  result.sort((a, b) => group(a) - group(b) || b.outputFit - a.outputFit || b.score - a.score || Number(b.key === previous?.key) - Number(a.key === previous?.key) ||
    a.expectedUsd - b.expectedUsd || b.dimensions[4]! - a.dimensions[4]! || a.tier - b.tier || (a.key < b.key ? -1 : Number(a.key > b.key)));
  if (previous && result[0]?.key !== previous.key) {
    const index = result.findIndex(route => route.key === previous.key);
    if (index > 0 && group(result[index]!) === group(result[0]!) && result[index]!.outputFit === result[0]!.outputFit &&
      (previous.held < policy.routing.holdCalls || result[0]!.score - result[index]!.score < policy.routing.switchMargin)) {
      result[index]!.retained = previous.held < policy.routing.holdCalls ? "hold" : "margin";
      result.unshift(result.splice(index, 1)[0]!);
    }
  }
  return result;
}
