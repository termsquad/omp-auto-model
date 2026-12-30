import type { AfterToolCallContext, AfterToolCallResult, AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { toolFailure } from "../core/decision";
import type { ObservationRating, ObservationSignal, ObservationSignalKind } from "../runtime/observations";

export type FeedbackAction = "solved" | "failed" | "prefer" | "avoid" | "undo";

export interface OutcomeHost {
  active(session: AgentSession): { taskId: string; generation: number } | undefined;
  emit(signals: readonly ObservationSignal[]): boolean;
  deleteSignals(entries: readonly { callId: string; kind: ObservationSignalKind }[]): boolean;
  deleteTaskSignals(taskId: string, kinds: readonly ObservationSignalKind[]): boolean;
  setTaskRating(rating: ObservationRating): boolean;
  commitFeedback(input: {
    deleteSignals?: readonly { callId: string; kind: ObservationSignalKind }[];
    signals?: readonly ObservationSignal[];
    rating?: ObservationRating;
  }): boolean;
}

export interface DeliveredCall {
  session: AgentSession;
  callId: string;
  taskId: string;
  sequence: number;
  generation: number;
  modelKey: string;
  effort: string;
  tier: number;
  assistant: AssistantMessage;
  base?: { key: string; effort: string; tier: number };
  effective?: { key: string; effort: string; tier: number };
  mainAttempts: number;
  preference?: "speed" | "quality";
  sink: ObservationSignal[];
}

interface TurnEndEvent {
  message: AgentMessage;
  toolResults: ToolResultMessage[];
}

interface AuthorRecord {
  sessionId: string;
  taskId: string;
  callId: string;
  generation: number;
  sequence: number;
  modelKey: string;
  effort: string;
  tier: number;
  toolNames: readonly string[];
  ambiguous: boolean;
  assistant: AssistantMessage;
  consumed: boolean;
}

interface CheckResult {
  signature: string;
  outcome: "pass" | "fail" | "unknown";
  kind: "bash" | "direct";
}

interface ToolDescriptor {
  assistant: AssistantMessage;
  batchKey: string;
  pairKey: string;
  id: string;
  name: string;
  isError: boolean;
  mutation: boolean;
  check?: CheckResult;
  invocation?: "invocation_error" | "loop";
  duplicate: boolean;
  used: boolean;
}

interface MutationAuthor {
  callId: string;
  modelKey: string;
  effort: string;
  tier: number;
  sequence: number;
}

interface TaskTracking {
  taskId: string;
  generation: number;
  sessionId: string;
  lastCall?: { callId: string; modelKey: string; effort: string; tier: number; sequence: number };
  mutations: Map<string, MutationAuthor>;
  pendingRepair?: {
    failedSignature: string;
    failedCallId: string;
    failedAuthorKey: string;
    failedSequence: number;
    repairCallId?: string;
    repairSequence?: number;
  };
  lastVerified?: { callId: string; signature: string };
  lastRepair?: { callId: string };
  cleanCandidate?: { callId: string; sequence: number };
  closed: boolean;
}

interface ClosedEpisode {
  sessionId: string;
  taskId: string;
  generation: number;
  lastCallId: string;
  modelKey: string;
  effort: string;
  tier: number;
}

interface TaskVotes {
  rating?: { callId: string; kind: "solved" | "failed" };
  preference?: { callId: string; kind: "prefer" | "avoid" };
  history: { category: "rating" | "preference"; callId: string; kind: ObservationSignalKind }[];
}

const DAY = 86_400_000;
const effortOrder = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const mutationTools = /^(?:write|edit|patch|apply_patch)$/;
const checkTools = /^(?:test|check|verify)$/;
const readTools = /^(?:read|grep|find|glob)$/;
const nonCapability = /(?:\bpermission denied\b|\bnot permitted\b|\bunauthorized\b|\bforbidden\b|\b401\b|\b402\b|\b429\b|\brate limit\b|\bquota\b|\btimed? ?out\b|\btimeout\b|\bECONN(?:REFUSED|RESET)\b|\bENOTFOUND\b|\bnetwork\b|\babort(?:ed)?\b|\bcancel(?:ed|led)?\b|\bMCP\b|\bunavailable\b)/i;
const noTests = /\b(?:0\s+(?:tests?|checks?|assertions?)\b|no\s+tests?(?:\s+(?:ran|found|executed))?\b)/i;
const verificationEvidence = /(?:AssertionError\b|ERR_ASSERTION\b|error TS\d+:|FAIL\s+\S+|tests?\s+failed|checks?\s+failed|compilation\s+failed|build\s+failed|type\s+error|SyntaxError\b|ReferenceError\b|TypeError\b|Expected\b[\s\S]*\b(?:received|got|actual|to be|to equal|to contain|to throw)|✗|not ok\s+\d+|\b[1-9]\d*\s+(?:failed|fail(?:ures?)?)\b|\b(?:failed|fail(?:ures?)?)\s*[:=]?\s*[1-9]\d*\b)/i;
const disallowedFlag = (token: string) => token === "--help" || token === "-h" || token === "--version" ||
  token.startsWith("--list") || token === "-list" || token.startsWith("-list=") || token === "-V" ||
  token === "--co" || token === "--collect-only" || token === "--dry-run" ||
  token.startsWith("--watch") || token === "--passWithNoTests" || token === "--no-run" ||
  token === "--showConfig" || token === "--show-config" || token.startsWith("--skip");

function stripZeroSummaries(text: string): string {
  return text
    .replace(/\b(?:0|none|no)\s+(?:skipped|failed|fail(?:ures?)?|errors?)\b/gi, " ")
    .replace(/\b(?:skipped|failed|fail(?:ures?)?|errors?)\s*[:=]\s*(?:0|none)\b/gi, " ");
}

function toolCallsOf(message: AssistantMessage): { id?: string; name?: string }[] {
  return message.content.filter(block => block.type === "toolCall")
    .map(block => ({ id: block.id, name: block.name }));
}

function equivalentAssistant(delivered: AssistantMessage, observed: AssistantMessage): boolean {
  if (delivered === observed) return true;
  if (delivered.role !== observed.role || delivered.provider !== observed.provider ||
      delivered.api !== observed.api || delivered.model !== observed.model ||
      delivered.stopReason !== observed.stopReason || delivered.timestamp !== observed.timestamp) return false;
  if (delivered.usage.input !== observed.usage.input || delivered.usage.output !== observed.usage.output ||
      delivered.usage.cacheRead !== observed.usage.cacheRead || delivered.usage.cacheWrite !== observed.usage.cacheWrite ||
      delivered.usage.totalTokens !== observed.usage.totalTokens) return false;
  const deliveredCalls = toolCallsOf(delivered);
  const observedCalls = toolCallsOf(observed);
  if (deliveredCalls.length !== observedCalls.length ||
      deliveredCalls.some((call, index) => call.name !== observedCalls[index]!.name)) return false;
  const deliveredContent = delivered.content.filter(block => block.type !== "toolCall");
  const observedContent = observed.content.filter(block => block.type !== "toolCall");
  if (deliveredContent.length !== observedContent.length) return false;
  for (let index = 0; index < deliveredContent.length; index++) {
    const left = deliveredContent[index]!;
    const right = observedContent[index]!;
    if (left.type !== right.type) return false;
    if (left.type === "text" && right.type === "text" && left.text !== right.text) return false;
    if (left.type === "thinking" && right.type === "thinking" && left.thinking !== right.thinking) return false;
  }
  return true;
}

function sha256(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function pairKey(id: string, name: string): string { return `${id}\0${name}`; }

function assistantPairs(message: AssistantMessage): { id: string; name: string }[] | undefined {
  const calls = message.content.filter(block => block.type === "toolCall");
  if (!calls.length) return [];
  const pairs = calls.map(call => ({ id: call.id, name: call.name }));
  if (pairs.some(pair => !pair.id || !pair.name) || new Set(pairs.map(pair => pair.id)).size !== pairs.length ||
      new Set(pairs.map(pair => pairKey(pair.id, pair.name))).size !== pairs.length) return;
  return pairs;
}

function invocationKind(toolName: string, content: ToolResultMessage["content"], isError: boolean):
  ToolDescriptor["invocation"] {
  if (!isError) return;
  const text = content.filter(part => part.type === "text").map(part => part.text).join("\n");
  const failure = toolFailure({ content, toolName });
  if (text.toLowerCase().includes("auto skipped a repeated tool call")) return "loop";
  if (!readTools.test(toolName) && !nonCapability.test(text) && !toolName.startsWith("mcp") &&
      failure === "invocation") return "invocation_error";
}

function simpleCheckSignature(toolName: string, args: Record<string, unknown>, details?: unknown): string | undefined {
  if (checkTools.test(toolName)) return sha256(JSON.stringify([toolName, args]));
  if (toolName !== "bash") return;
  const command = args.command;
  if (typeof command !== "string") return;
  const trimmed = command.trim();
  if (!trimmed || !/^[A-Za-z0-9._/=\- ]+$/.test(trimmed)) return;
  const tokens = trimmed.split(/ +/);
  if (tokens.some(disallowedFlag)) return;
  let start = 0;
  if (tokens[0] === "bun" && tokens[1] === "test") start = 2;
  else if (tokens[0] === "bun" && tokens[1] === "run" && tokens[2] === "test") start = 3;
  else if ((tokens[0] === "npm" || tokens[0] === "pnpm") && tokens[1] === "test") start = 2;
  else if (tokens[0] === "pytest") start = 1;
  else if (tokens[0] === "python" && tokens[1] === "-m" && tokens[2] === "pytest") start = 3;
  else if (tokens[0] === "cargo" && tokens[1] === "test") start = 2;
  else if (tokens[0] === "go" && tokens[1] === "test") start = 2;
  else if (tokens[0] === "tsc" && tokens[1] === "--noEmit") start = 2;
  else return;
  if (tokens.length < start) return;
  const cwd = details && typeof details === "object" && !Array.isArray(details) &&
    typeof (details as Record<string, unknown>).cwd === "string" ? (details as Record<string, unknown>).cwd as string : "";
  return sha256(JSON.stringify(["bash", tokens, cwd, args.timeout ?? null, args.pty ?? null, args.ready ?? null, args.notify ?? null]));
}

function detailFlags(details: unknown): { incomplete: boolean; exitCode?: number; native: boolean; service: boolean } {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return { incomplete: false, native: false, service: false };
  }
  const record = details as Record<string, unknown>;
  const background = Array.isArray(record.backgroundJobs) && record.backgroundJobs.length > 0;
  const service = record.service !== undefined && record.service !== null;
  const incomplete = record.outputIncomplete === true || record.timedOut === true || background;
  const exitCode = typeof record.exitCode === "number" && Number.isFinite(record.exitCode) ? record.exitCode : undefined;
  return { incomplete, exitCode, native: true, service };
}

function checkOutcome(toolName: string, content: ToolResultMessage["content"], isError: boolean,
  details: unknown): "pass" | "fail" | "unknown" {
  const raw = content.filter(part => part.type === "text").map(part => part.text).join("\n");
  const text = stripZeroSummaries(raw);
  const failure = toolFailure({ content, toolName });
  const flags = detailFlags(details);
  const cleaned = stripZeroSummaries(raw);
  const skipped = noTests.test(raw) || /\bskipped\b/i.test(cleaned);
  const failed = /\b(?:[1-9]\d*\s+(?:failed|fail(?:ures?)?)|(?:failed|fail(?:ures?)?)\s*[:=]?\s*[1-9]\d*|tests?\s+failed|checks?\s+failed|FAIL\s+\S+)\b/i.test(cleaned);
  if (toolName === "bash") {
    if (!flags.incomplete && !flags.service && (flags.exitCode === undefined || flags.exitCode === 0) && !isError) {
      if (!flags.native || skipped) return "unknown";
      return failed && verificationEvidence.test(text) ? "fail" : "pass";
    }
    if (!flags.incomplete && !flags.service && isError && !nonCapability.test(text) &&
        (failure === "verification" || failed) && verificationEvidence.test(text)) return "fail";
    return "unknown";
  }
  if (flags.incomplete || flags.service) return "unknown";
  if (!isError) {
    if (flags.exitCode !== undefined && flags.exitCode !== 0) return "unknown";
    if (skipped) return "unknown";
    return failed && verificationEvidence.test(text) ? "fail" : "pass";
  }
  return !nonCapability.test(text) && failure === "verification" && verificationEvidence.test(text) ? "fail" : "unknown";
}

export class OutcomeTracker {
  #host: OutcomeHost;
  #authorsByMessage = new WeakMap<AssistantMessage, AuthorRecord>();
  #activeAuthors = new Map<string, AuthorRecord>();
  #descriptorsByMessage = new WeakMap<AssistantMessage, Map<string, ToolDescriptor>>();
  #pendingDescriptors: ToolDescriptor[] = [];
  #tasks = new Map<string, TaskTracking>();
  #lastClosed: ClosedEpisode | undefined;
  #preferences = new Map<string, { callId: string; kind: ObservationSignalKind }>();
  #votes = new Map<string, TaskVotes>();

  constructor(host: OutcomeHost) {
    this.#host = host;
  }

  #signal(callId: string, kind: ObservationSignalKind, result: string, now = Date.now(),
    extra: Partial<ObservationSignal> = {}): ObservationSignal {
    return { callId, kind, result, day: Math.floor(now / DAY), at: now, ...extra };
  }

  #taskFor(taskId: string, generation: number, sessionId: string): TaskTracking {
    const existing = this.#tasks.get(taskId);
    if (existing && (existing.generation !== generation || existing.sessionId !== sessionId)) {
      this.#tasks.delete(taskId);
      this.#preferences.delete(taskId);
      this.#votes.delete(taskId);
      if (this.#lastClosed?.taskId === taskId) this.#lastClosed = undefined;
    }
    let task = this.#tasks.get(taskId);
    if (!task) {
      task = { taskId, generation, sessionId, mutations: new Map(), closed: false };
      this.#tasks.set(taskId, task);
    }
    return task;
  }

  #registerAuthor(info: DeliveredCall): void {
    const calls = toolCallsOf(info.assistant);
    const previous = this.#activeAuthors.get(info.session.sessionId);
    if (!calls.length) {
      if (previous) previous.consumed = true;
      this.#activeAuthors.delete(info.session.sessionId);
      return;
    }
    if (previous && !previous.consumed) {
      previous.consumed = true;
      this.#expireMessage(previous.assistant, previous.callId);
      if (previous.toolNames.some(name => mutationTools.test(name))) this.#invalidateTaskById(previous.taskId);
    }
    const pairs = assistantPairs(info.assistant);
    const record: AuthorRecord = {
      sessionId: info.session.sessionId, taskId: info.taskId, callId: info.callId,
      generation: info.generation, sequence: info.sequence, modelKey: info.modelKey,
      effort: info.effort, tier: info.tier, toolNames: calls.map(call => call.name ?? ""),
      ambiguous: !pairs, assistant: info.assistant, consumed: false,
    };
    this.#authorsByMessage.set(info.assistant, record);
    this.#activeAuthors.set(info.session.sessionId, record);
  }

  deliver(info: DeliveredCall): void {
    const active = this.#host.active(info.session);
    if (!active || active.taskId !== info.taskId || active.generation !== info.generation) return;
    if (this.#lastClosed && this.#lastClosed.generation !== info.generation) this.#lastClosed = undefined;
    const now = Date.now();
    const task = this.#taskFor(info.taskId, info.generation, info.session.sessionId);
    task.closed = false;
    if (info.assistant.stopReason === "length" &&
        (info.assistant.usage.output > 0 || info.assistant.content.some(block => block.type !== "toolCall" &&
          (block.type === "text" ? block.text.trim().length > 0 : block.type === "thinking" && block.thinking.trim().length > 0)))) {
      info.sink.push(this.#signal(info.callId, "truncated", "length", now));
    }
    if (info.mainAttempts > 1) info.sink.push(this.#signal(info.callId, "retry", "attempt", now));
    if (info.base && info.effective && (info.base.key !== info.effective.key || info.base.effort !== info.effective.effort)) {
      info.sink.push(this.#signal(info.callId, "fallback", "switched", now));
    }
    const previous = task.lastCall;
    if (previous) {
      const previousEffort = effortOrder.indexOf(previous.effort as (typeof effortOrder)[number]);
      const currentEffort = effortOrder.indexOf(info.effort as (typeof effortOrder)[number]);
      const raisedEffort = previousEffort >= 0 && currentEffort >= 0 && currentEffort > previousEffort;
      if (info.tier > previous.tier || raisedEffort) info.sink.push(this.#signal(info.callId, "escalation", "raised", now));
      if (info.modelKey !== previous.modelKey) {
        info.sink.push(this.#signal(info.callId, "switch", "changed", now));
      }
    }
    task.lastCall = { callId: info.callId, modelKey: info.modelKey, effort: info.effort, tier: info.tier, sequence: info.sequence };
    if (info.preference) {
      const kind: ObservationSignalKind = info.preference === "speed" ? "preference_speed" : "preference_quality";
      const existing = this.#preferences.get(info.taskId);
      if (!existing || existing.kind !== kind) {
        if (existing) this.#host.deleteSignals([{ callId: existing.callId, kind: existing.kind }]);
        info.sink.push(this.#signal(info.callId, kind, info.preference, now, { preference: info.preference }));
        this.#preferences.set(info.taskId, { callId: info.callId, kind });
      }
    }
    this.#registerAuthor(info);
  }

  observeTool(session: AgentSession, ctx: AfterToolCallContext, override: AfterToolCallResult | void): void {
    const active = this.#host.active(session);
    if (!active) return;
    const toolName = ctx.toolCall.name;
    const id = ctx.toolCall.id;
    const isError = override?.isError ?? ctx.isError;
    const content = (override?.content ?? ctx.result.content) as unknown as ToolResultMessage["content"];
    const details = override?.details ?? ctx.result.details;
    const author = this.#findAuthor(session, ctx.assistantMessage);
    if (author && (author.taskId !== active.taskId || author.generation !== active.generation ||
        author.sessionId !== session.sessionId)) return;
    const descriptor: ToolDescriptor = {
      assistant: ctx.assistantMessage, batchKey: author?.callId ?? "", pairKey: pairKey(id, toolName),
      id, name: toolName, isError, mutation: mutationTools.test(toolName) && !isError,
      duplicate: false, used: false,
    };
    const invocation = invocationKind(toolName, content, isError);
    if (invocation) descriptor.invocation = invocation;
    const signature = simpleCheckSignature(toolName, ctx.args, details);
    if (signature) {
      descriptor.check = {
        signature, outcome: checkOutcome(toolName, content, isError, details),
        kind: toolName === "bash" ? "bash" : "direct",
      };
    }
    let map = this.#descriptorsByMessage.get(ctx.assistantMessage);
    if (!map) {
      map = new Map();
      this.#descriptorsByMessage.set(ctx.assistantMessage, map);
    }
    const existing = map.get(descriptor.pairKey);
    if (existing) {
      existing.duplicate = true;
      descriptor.duplicate = true;
      return;
    }
    map.set(descriptor.pairKey, descriptor);
    this.#pendingDescriptors.push(descriptor);
    if (this.#pendingDescriptors.length > 64) this.#pendingDescriptors.shift();
  }

  #findAuthor(session: AgentSession, message: AssistantMessage): AuthorRecord | undefined {
    const direct = this.#authorsByMessage.get(message);
    if (direct) return !direct.consumed && direct.sessionId === session.sessionId ? direct : undefined;
    const active = this.#activeAuthors.get(session.sessionId);
    if (!active || active.consumed || active.sessionId !== session.sessionId) return undefined;
    return equivalentAssistant(active.assistant, message) ? active : undefined;
  }

  #findDescriptor(author: AuthorRecord, message: AssistantMessage, id: string, name: string):
    { descriptor?: ToolDescriptor; duplicate: boolean } {
    const direct = this.#descriptorsByMessage.get(message)?.get(pairKey(id, name));
    if (direct) {
      if (direct.duplicate) return { duplicate: true };
      if (direct.used) return { duplicate: false };
      if (direct.batchKey === "") {
        if (direct.assistant !== message || author.ambiguous) return { duplicate: true };
        direct.batchKey = author.callId;
        return { descriptor: direct, duplicate: false };
      }
      if (direct.batchKey === author.callId) return { descriptor: direct, duplicate: false };
      return { duplicate: true };
    }
    const matches = this.#pendingDescriptors.filter(descriptor => {
      if (descriptor.used || descriptor.id !== id || descriptor.name !== name) return false;
      if (descriptor.assistant === message) {
        return descriptor.batchKey === "" || descriptor.batchKey === author.callId;
      }
      return descriptor.batchKey === author.callId && equivalentAssistant(descriptor.assistant, message);
    });
    if (matches.length > 1) return { duplicate: true };
    const match = matches[0];
    if (!match) return { duplicate: false };
    if (match.duplicate) return { duplicate: true };
    if (match.batchKey === "") {
      if (match.assistant !== message || author.ambiguous) return { duplicate: true };
      match.batchKey = author.callId;
    }
    return { descriptor: match, duplicate: false };
  }

  #expireMessage(message: AssistantMessage, batchKey?: string): void {
    const map = this.#descriptorsByMessage.get(message);
    if (map) for (const descriptor of map.values()) descriptor.used = true;
    this.#pendingDescriptors = this.#pendingDescriptors.filter(descriptor => {
      const expired = descriptor.assistant === message || (batchKey !== undefined && descriptor.batchKey === batchKey);
      if (expired) descriptor.used = true;
      return !expired;
    });
  }

  #invalidateTaskById(taskId: string): void {
    const task = this.#tasks.get(taskId);
    if (!task) return;
    this.#invalidateTask(task);
    task.mutations.clear();
  }

  #invalidateTask(task: TaskTracking, clearRepair = true): void {
    if (task.lastVerified) {
      this.#host.deleteSignals([{ callId: task.lastVerified.callId, kind: "check_pass" }]);
      task.lastVerified = undefined;
    }
    if (task.lastRepair) {
      this.#host.deleteSignals([{ callId: task.lastRepair.callId, kind: "repair" }]);
      task.lastRepair = undefined;
    }
    if (task.cleanCandidate) {
      this.#host.deleteSignals([{ callId: task.cleanCandidate.callId, kind: "clean" }]);
      task.cleanCandidate = undefined;
    }
    if (clearRepair) task.pendingRepair = undefined;
  }

  #syntheticDescriptor(message: AssistantMessage, pair: { id: string; name: string },
    result: ToolResultMessage, batchKey: string): ToolDescriptor | undefined {
    const invocation = invocationKind(pair.name, result.content, result.isError);
    if (!invocation) return;
    return {
      assistant: message, batchKey, pairKey: pairKey(pair.id, pair.name), id: pair.id, name: pair.name,
      isError: true, mutation: false, invocation, duplicate: false, used: false,
    };
  }

  turnEnd(session: AgentSession, event: TurnEndEvent): void {
    if (event.message.role !== "assistant") return;
    const message = event.message;
    const calls = toolCallsOf(message);
    const author = this.#findAuthor(session, message);
    if (message.stopReason === "aborted" || message.stopReason === "error") {
      if (author) {
        author.consumed = true;
        if (this.#activeAuthors.get(session.sessionId) === author) this.#activeAuthors.delete(session.sessionId);
        const active = this.#host.active(session);
        if (calls.some(call => mutationTools.test(call.name ?? "")) && active && active.taskId === author.taskId &&
            active.generation === author.generation && author.sessionId === session.sessionId) {
          this.#invalidateTaskById(author.taskId);
        }
        this.#expireMessage(message, author.callId);
        this.#expireMessage(author.assistant, author.callId);
      } else {
        this.#expireMessage(message);
      }
      return;
    }
    const pairs = assistantPairs(message);
    if (!pairs) {
      if (calls.length) {
        if (author) {
          author.consumed = true;
          if (this.#activeAuthors.get(session.sessionId) === author) this.#activeAuthors.delete(session.sessionId);
          const active = this.#host.active(session);
          if (active && active.taskId === author.taskId && active.generation === author.generation &&
              author.sessionId === session.sessionId) this.#invalidateTaskById(author.taskId);
          this.#expireMessage(message, author.callId);
          this.#expireMessage(author.assistant, author.callId);
        } else {
          this.#expireMessage(message);
        }
        return;
      }
      this.#expireMessage(message);
      return;
    }
    if (!pairs.length) {
      this.#expireMessage(message);
      return;
    }
    if (!author) {
      this.#expireMessage(message);
      return;
    }
    author.consumed = true;
    if (this.#activeAuthors.get(session.sessionId) === author) this.#activeAuthors.delete(session.sessionId);
    const expire = () => {
      this.#expireMessage(message, author.callId);
      this.#expireMessage(author.assistant, author.callId);
    };
    const active = this.#host.active(session);
    if (!active || active.taskId !== author.taskId || active.generation !== author.generation ||
        author.sessionId !== session.sessionId) {
      expire();
      return;
    }
    if (author.ambiguous) {
      this.#invalidateTaskById(author.taskId);
      expire();
      return;
    }
    const task = this.#tasks.get(author.taskId);
    const incomplete = (duplicateIds = false) => {
      if (task && (duplicateIds || pairs.some(pair => mutationTools.test(pair.name)))) {
        this.#invalidateTask(task);
        task.mutations.clear();
      }
      expire();
    };
    const results = event.toolResults ?? [];
    if (results.length !== pairs.length) { incomplete(); return; }
    const resultsByKey = new Map<string, ToolResultMessage>();
    for (const result of results) {
      const key = pairKey(result.toolCallId, result.toolName);
      if (resultsByKey.has(key)) { incomplete(); return; }
      resultsByKey.set(key, result);
    }
    const batch: ToolDescriptor[] = [];
    for (const pair of pairs) {
      const result = resultsByKey.get(pairKey(pair.id, pair.name));
      if (!result) { incomplete(); return; }
      const lookup = this.#findDescriptor(author, message, pair.id, pair.name);
      if (lookup.duplicate) { incomplete(true); return; }
      const descriptor = lookup.descriptor ?? this.#syntheticDescriptor(message, pair, result, author.callId);
      if (!descriptor || descriptor.isError !== result.isError) { incomplete(); return; }
      if (descriptor.invocation !== invocationKind(pair.name, result.content, result.isError)) {
        incomplete();
        return;
      }
      if (descriptor.check) {
        const outcome = checkOutcome(pair.name, result.content, result.isError, result.details);
        if (descriptor.check.outcome !== outcome) { incomplete(); return; }
        descriptor.check = { ...descriptor.check, outcome };
      }
      batch.push(descriptor);
    }
    for (const descriptor of batch) descriptor.used = true;
    expire();
    for (const descriptor of batch) this.#applyTool(session, author, descriptor);
  }

  #applyTool(session: AgentSession, author: AuthorRecord, descriptor: ToolDescriptor): void {
    const active = this.#host.active(session);
    if (!active || active.taskId !== author.taskId || active.generation !== author.generation) return;
    const task = this.#taskFor(author.taskId, author.generation, author.sessionId);
    const now = Date.now();
    if (descriptor.invocation) {
      this.#host.emit([this.#signal(author.callId, descriptor.invocation, "error", now, { author: author.callId })]);
    }
    if (descriptor.mutation) {
      this.#invalidateTask(task, false);
      if (task.pendingRepair) {
        task.pendingRepair.repairCallId = author.callId;
        task.pendingRepair.repairSequence = author.sequence;
      }
      const key = `${author.modelKey}\0${author.effort}`;
      task.mutations.set(key, { callId: author.callId, modelKey: author.modelKey, effort: author.effort,
        tier: author.tier, sequence: author.sequence });
      return;
    }
    if (!descriptor.check || descriptor.check.outcome === "unknown") return;
    if (task.mutations.size !== 1) {
      if (task.mutations.size > 1) {
        task.mutations.clear();
        task.pendingRepair = undefined;
      }
      return;
    }
    const mutation = [...task.mutations.values()][0]!;
    const pending = task.pendingRepair;
    if (pending && pending.failedSignature !== descriptor.check.signature) {
      // An unrelated verification result must not consume the correction
      // author before the failed check is repeated.
      if (descriptor.check.outcome === "fail") {
        this.#host.emit([this.#signal(mutation.callId, "check_fail", "fail", now, { author: mutation.callId })]);
        task.cleanCandidate = undefined;
      }
      return;
    }
    if (descriptor.check.outcome === "pass") {
      task.mutations.clear();
      this.#host.emit([this.#signal(mutation.callId, "check_pass", "pass", now, { author: mutation.callId })]);
      let repaired = false;
      if (pending && pending.failedSignature === descriptor.check.signature) {
        if (pending.repairCallId) {
          const repairCallId = pending.repairCallId;
          this.#host.emit([this.#signal(pending.failedCallId, "repair", "repaired", now, {
            ordinalStart: pending.failedSequence,
            ordinalEnd: author.sequence,
            author: repairCallId,
          })]);
          task.lastRepair = { callId: pending.failedCallId };
          repaired = true;
        }
        task.pendingRepair = undefined;
      }
      if (!repaired && !task.pendingRepair) {
        task.cleanCandidate = { callId: mutation.callId, sequence: mutation.sequence };
      } else {
        task.cleanCandidate = undefined;
      }
      task.lastVerified = { callId: mutation.callId, signature: descriptor.check.signature };
      return;
    }
    task.mutations.clear();
    const repeated = pending?.failedSignature === descriptor.check.signature;
    if (pending) {
      this.#host.emit([this.#signal(mutation.callId, "check_fail", "fail", now, { author: mutation.callId })]);
      if (repeated) {
        pending.repairCallId = undefined;
        pending.repairSequence = undefined;
      }
    } else {
      this.#host.emit([this.#signal(mutation.callId, "check_fail", "fail", now, { author: mutation.callId }),
        this.#signal(mutation.callId, "first_check_failed", "fail", now, { author: mutation.callId })]);
      task.pendingRepair = {
        failedSignature: descriptor.check.signature, failedCallId: mutation.callId,
        failedAuthorKey: `${mutation.modelKey}\0${mutation.effort}`, failedSequence: author.sequence,
      };
    }
    task.cleanCandidate = undefined;
  }

  agentEnd(session: AgentSession, interrupted = false): void {
    const active = this.#host.active(session);
    if (this.#lastClosed && active && this.#lastClosed.generation !== active.generation) this.#lastClosed = undefined;
    if (active) {
      const task = this.#tasks.get(active.taskId);
      if (task && task.generation === active.generation && task.sessionId === session.sessionId) {
        if (interrupted) {
          this.#invalidateTask(task);
        } else {
          if (task.cleanCandidate) {
            const now = Date.now();
            this.#host.emit([this.#signal(task.cleanCandidate.callId, "clean", "clean", now,
              { author: task.cleanCandidate.callId })]);
          }
          task.closed = true;
          if (task.lastCall) {
            this.#lastClosed = {
              sessionId: task.sessionId, taskId: task.taskId, generation: task.generation,
              lastCallId: task.lastCall.callId, modelKey: task.lastCall.modelKey,
              effort: task.lastCall.effort, tier: task.lastCall.tier,
            };
          }
        }
      }
    }
    this.#authorsByMessage = new WeakMap();
    this.#activeAuthors.clear();
    this.#descriptorsByMessage = new WeakMap();
    this.#pendingDescriptors = [];
  }

  reopenTask(taskId: string): void {
    const task = this.#tasks.get(taskId);
    if (task) {
      task.closed = false;
      task.cleanCandidate = undefined;
    }
    if (this.#lastClosed?.taskId === taskId) this.#lastClosed = undefined;
    try {
      this.#host.deleteTaskSignals(taskId, ["solved", "failed", "clean"]);
      this.#host.setTaskRating("unknown");
    } catch { /* Observation is optional. */ }
    const votes = this.#votes.get(taskId);
    if (votes) {
      votes.rating = undefined;
      votes.history = votes.history.filter(entry => entry.category !== "rating");
    }
  }

  compact(): void {
    this.#authorsByMessage = new WeakMap();
    this.#activeAuthors.clear();
    this.#descriptorsByMessage = new WeakMap();
    this.#pendingDescriptors = [];
  }

  reset(): void {
    this.#tasks.clear();
    this.#lastClosed = undefined;
    this.#preferences.clear();
    this.#votes.clear();
    this.compact();
  }

  lastClosed(): Readonly<ClosedEpisode> | undefined { return this.#lastClosed; }

  feedback(action: FeedbackAction): string {
    const closed = this.#lastClosed;
    if (!closed) return "No current Auto task to rate.";
    const failure = "Could not update local Auto feedback.";
    let votes = this.#votes.get(closed.taskId);
    if (!votes) {
      votes = { history: [] };
      this.#votes.set(closed.taskId, votes);
    }
    if (action === "undo") {
      const last = votes.history.at(-1);
      if (!last) return "Nothing to undo.";
      const ok = this.#host.commitFeedback({
        deleteSignals: [{ callId: last.callId, kind: last.kind }],
        ...(last.category === "rating" ? { rating: "unknown" as const } : {}),
      });
      if (!ok) return failure;
      votes.history.pop();
      if (last.category === "rating") votes.rating = undefined; else votes.preference = undefined;
      return "Auto feedback undone.";
    }
    const now = Date.now();
    if (action === "solved" || action === "failed") {
      const signal = this.#signal(closed.lastCallId, action, action, now, { rating: action });
      const deletes = votes.rating ? [{ callId: votes.rating.callId, kind: votes.rating.kind }] : [];
      if (!this.#host.commitFeedback({ deleteSignals: deletes, signals: [signal], rating: action })) return failure;
      votes.rating = { callId: closed.lastCallId, kind: action };
      votes.history = votes.history.filter(entry => entry.category !== "rating");
      votes.history.push({ category: "rating", callId: closed.lastCallId, kind: action });
      return `Recorded task feedback: ${action}.`;
    }
    const deletes = votes.preference ? [{ callId: votes.preference.callId, kind: votes.preference.kind }] : [];
    const signal = this.#signal(closed.lastCallId, action, action, now, { author: closed.lastCallId });
    if (!this.#host.commitFeedback({ deleteSignals: deletes, signals: [signal] })) return failure;
    votes.preference = { callId: closed.lastCallId, kind: action };
    votes.history = votes.history.filter(entry => entry.category !== "preference");
    votes.history.push({ category: "preference", callId: closed.lastCallId, kind: action });
    return `Recorded model preference: ${action}.`;
  }
}
