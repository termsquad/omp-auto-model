import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import { deriveCall, measureContext, selectRoutes, type ContextLimits, type Route, type SelectionState, type Tier } from "../src/core/decision";
import { quotaFor, type QuotaWindow } from "../src/core/quota";
import { build, contextFor, tokenizer } from "./fixtures";

const scalar = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);
const sensitiveKey = /(?:api[-_]?key|access[-_]?key|secret[-_]?key|access[-_]?token|refresh[-_]?token|session[-_]?token|token\b|secret\b|client[-_]?secret|api[-_]?secret|password\b|passwd\b|passphrase\b|pwd\b|credential|authorization|bearer\b|cookie|private[-_]?key|base[-_]?url|base[-_]?uri|endpoint|headers?\b|url\b|uri\b|hostname\b|host\b|origin\b|proxy\b|(?:^|[._-])auth(?:$|[._-]))/i;
const endpointValue = /[a-z][a-z0-9+.-]*:\/\//i;
const flat = z.record(z.string(), scalar).superRefine((value, ctx) => {
  for (const [key, item] of Object.entries(value)) {
    if (sensitiveKey.test(key)) {
      ctx.addIssue({ code: "custom", path: [key], message: "sensitive field" });
      return;
    }
    if (typeof item === "string" && endpointValue.test(item)) {
      ctx.addIssue({ code: "custom", path: [key], message: "endpoint value" });
      return;
    }
  }
});
const safeIssuePath: Record<string, true> = {
  version: true, id: true, family: true, steps: true, at: true, context: true, available: true, windows: true,
  expectedFloor: true, effects: true, messages: true, role: true, timestamp: true, content: true, provider: true,
  api: true, model: true, stopReason: true, toolCallId: true, toolName: true, isError: true, tools: true, name: true,
  description: true, parameters: true, systemPrompt: true, scope: true, fetchedAt: true, remaining: true,
  resetsAt: true, durationMs: true, exhausted: true, unit: true, windowId: true, resetKind: true, used: true,
  limit: true, conflicting: true, accountId: true, projectId: true, orgId: true, modelId: true, tier: true,
  shared: true, sharedGroup: true, arguments: true, thoughtSignature: true, rawBlock: true, customWireName: true,
  type: true, text: true, mimeType: true, data: true,
};
const textBlock = z.strictObject({ type: z.literal("text"), text: z.string().max(50_000) });
const imageBlock = z.strictObject({ type: z.literal("image"), mimeType: z.literal("image/png"), data: z.string().max(256) });
const contentBlock = z.union([textBlock, imageBlock]);
const toolCall = z.strictObject({
  type: z.literal("toolCall"), id: z.string().min(1).max(64), name: z.string().min(1).max(64),
  arguments: flat.default({}), thoughtSignature: z.string().max(128).optional(),
  rawBlock: z.string().max(128).optional(), customWireName: z.string().max(64).optional(),
});
const userMessage = z.strictObject({
  role: z.literal("user"), timestamp: z.number().finite().nonnegative(),
  content: z.union([z.string().max(50_000), z.array(contentBlock).min(1).max(16)]),
});
const assistantMessage = z.strictObject({
  role: z.literal("assistant"), timestamp: z.number().finite().nonnegative(),
  provider: z.string().min(1).max(64).optional(), api: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(128).optional(), stopReason: z.enum(["stop", "length", "toolUse", "error"]).default("stop"),
  content: z.array(z.union([textBlock, toolCall])).max(32),
});
const toolResult = z.strictObject({
  role: z.literal("toolResult"), toolCallId: z.string().min(1).max(64), toolName: z.string().min(1).max(64),
  timestamp: z.number().finite().nonnegative(), isError: z.boolean().default(false),
  content: z.array(contentBlock).min(1).max(16),
});
const message = z.discriminatedUnion("role", [userMessage, assistantMessage, toolResult]);
const tool = z.strictObject({
  name: z.string().min(1).max(64), description: z.string().max(512).default("Inert fixture tool"),
  parameters: flat.default({ type: "object" }),
});
const context = z.strictObject({
  systemPrompt: z.array(z.string().max(4096)).max(16).optional(),
  messages: z.array(message).min(1).max(64),
  tools: z.array(tool).max(16).optional(),
});
const scope = z.strictObject({
  provider: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/i).max(64),
  accountId: z.string().min(1).max(128).optional(), projectId: z.string().min(1).max(128).optional(),
  orgId: z.string().min(1).max(128).optional(), modelId: z.string().min(1).max(128).optional(),
  tier: z.string().min(1).max(64).optional(), windowId: z.string().min(1).max(64).optional(),
  shared: z.boolean().optional(), sharedGroup: z.string().min(1).max(128).optional(),
});
const quotaWindow = z.strictObject({
  scope, fetchedAt: z.number().finite().nonnegative(), remaining: z.number().finite().min(0).max(1).optional(),
  resetsAt: z.number().finite().nonnegative().optional(), durationMs: z.number().finite().positive().optional(),
  exhausted: z.boolean(),
  unit: z.enum(["percent", "tokens", "requests", "credits", "usd", "kwh", "minutes", "bytes", "unknown"]).optional(),
  resetKind: z.enum(["incremental", "unspecified"]).optional(),
  used: z.number().finite().nonnegative().optional(), limit: z.number().finite().positive().optional(),
  windowId: z.union([z.string().min(1).max(64), z.number().finite()]).optional(), conflicting: z.boolean().optional(),
});
const step = z.strictObject({
  at: z.number().finite().nonnegative(), context, available: z.array(z.number().int().min(0)).min(1).max(8),
  windows: z.array(quotaWindow).max(32), expectedFloor: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  effects: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
const sessionSchema = z.strictObject({
  version: z.literal(1), id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).max(128),
  family: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).max(64),
  steps: z.array(step).min(1).max(256),
});

type ParsedStep = z.infer<typeof step>;
type ParsedSession = z.infer<typeof sessionSchema>;
export type Session = ParsedSession & { line: number };
export type ReplaySelector = typeof selectRoutes;
type ArmStep = { selected: string | null; effort: string | null; floor: Tier; blocked: boolean; observed_path_only: boolean };
type Arm = { arm: string; steps: ArmStep[]; resolution: null };

function invalid(line: number, reason: string): never {
  throw new Error(`Session line ${line}: ${reason}`);
}

function issueReason(issue: { code?: string; message?: string } | undefined): string {
  if (issue?.code === "custom" && (issue.message === "sensitive field" || issue.message === "endpoint value")) {
    return issue.message;
  }
  return issue?.code ?? "invalid";
}

const fixtureUsage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function fixtureContext(value: z.infer<typeof context>): Context {
  const messages = value.messages.map(item => {
    if (item.role === "user") return { role: "user", timestamp: item.timestamp, content: item.content };
    if (item.role === "assistant") return {
      role: "assistant", timestamp: item.timestamp, provider: item.provider ?? "replay",
      api: item.api ?? "openai-completions", model: item.model ?? "route-0", stopReason: item.stopReason,
      usage: fixtureUsage, content: item.content,
    };
    return { role: "toolResult", toolCallId: item.toolCallId, toolName: item.toolName, timestamp: item.timestamp,
      isError: item.isError, content: item.content };
  });
  return {
    ...(value.systemPrompt ? { systemPrompt: value.systemPrompt } : {}),
    messages,
    ...(value.tools ? { tools: value.tools.map(item => ({ name: item.name, description: item.description, parameters: item.parameters })) } : {}),
  } as unknown as Context;
}

export function readSessions(path: string): Session[] {
  const sessions: Session[] = [];
  const seen = new Set<string>();
  for (const [index, text] of readFileSync(path, "utf8").split("\n").entries()) {
    const line = index + 1;
    if (!text.trim()) continue;
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { invalid(line, "invalid JSON"); }
    const parsed = sessionSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const safePath = issue?.path.map(segment => typeof segment === "number" ? String(segment)
        : typeof segment === "string" && Object.hasOwn(safeIssuePath, segment) ? segment : "field").join(".") || "session";
      invalid(line, `${safePath} ${issueReason(issue)}`);
    }
    const session = parsed.data;
    if (seen.has(session.id)) invalid(line, "duplicate session id");
    seen.add(session.id);
    let previous: number | undefined;
    let previousEffects: number | undefined;
    for (const [index, item] of session.steps.entries()) {
      if (previous !== undefined && item.at <= previous) invalid(line, "step times must increase");
      if (item.context.messages.some(message => message.timestamp > item.at)) {
        invalid(line, `step ${index + 1} message timestamp is after the step clock`);
      }
      if (item.windows.some(window => window.fetchedAt > item.at)) {
        invalid(line, `step ${index + 1} quota timestamp is after the step clock`);
      }
      previous = item.at;
      if (previousEffects !== undefined && item.effects < previousEffects) invalid(line, "effects must be cumulative");
      previousEffects = item.effects;
      if (new Set(item.available).size !== item.available.length) invalid(line, "duplicate available index");
      for (const available of item.available) if (available < 0 || available >= 8) invalid(line, "available index outside pool");
    }
    sessions.push({ ...session, line });
  }
  if (!sessions.length) throw new Error("No sessions found in input.");
  return sessions;
}

const { list, policy } = build(8);
const provider = policy.providers.replay!;

function inputFor(item: ParsedStep) {
  const source = fixtureContext(item.context);
  const need = deriveCall(source);
  return {
    need, context: source,
    candidates: item.available.map(index => list[index]!),
    policy, tokenizer,
    quota: (candidate: (typeof list)[number]) => quotaFor(item.windows as unknown as QuotaWindow[],
      { provider: candidate.model.provider, modelId: candidate.model.id }, item.at, provider),
  };
}

function keyOrder(a: Route, b: Route): number {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function seededOrder(keys: readonly string[], replaySeed: number): string[] {
  const order = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let state = (Math.trunc(replaySeed) >>> 0) ^ 0x9e3779b9;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  for (let index = order.length - 1; index > 0; index--) {
    const swap = Math.floor(next() * (index + 1));
    [order[index], order[swap]] = [order[swap]!, order[index]!];
  }
  return order;
}

function rotationRoute(order: readonly string[], previousKey: string | undefined, eligible: readonly Route[]): Route | undefined {
  if (!eligible.length || !order.length) return undefined;
  const byKey = new Map(eligible.map(route => [route.key, route] as const));
  const start = previousKey === undefined ? 0 : (order.indexOf(previousKey) + 1) % order.length;
  for (let offset = 0; offset < order.length; offset++) {
    const route = byKey.get(order[(start + offset) % order.length]!);
    if (route) return route;
  }
  return undefined;
}

function fixedResult(route: Route | undefined, measured: ContextLimits, item: ParsedStep, select: ReplaySelector) {
  if (!route) return { selected: null, effort: null, blocked: true };
  const input = inputFor(item);
  const viable = select({ ...input, pin: route.effort === "native" ? undefined : route.effort }, measured)
    .some(candidate => candidate.key === route.key && candidate.effort === route.effort);
  return viable ? { selected: route.key, effort: route.effort, blocked: false }
    : { selected: null, effort: null, blocked: true };
}

export function runSession(session: Session, replaySeed: number, select: ReplaySelector = selectRoutes) {
  const steps: ArmStep[][] = [];
  const initialInput = inputFor(session.steps[0]!);
  const initialMeasured = measureContext(initialInput);
  const initial = select(initialInput, initialMeasured);
  const economy = [...initial].sort((a, b) => a.expectedUsd - b.expectedUsd || a.tier - b.tier || keyOrder(a, b))[0];
  const capable = [...initial].sort((a, b) => b.tier - a.tier || keyOrder(a, b))[0];
  const rotationOrder = seededOrder(list.map(candidate => candidate.key), replaySeed);
  let rotationKey: string | undefined;
  const previous: Record<string, SelectionState | undefined> = { base: undefined, candidate: undefined };
  for (const [index, item] of session.steps.entries()) {
    const input = inputFor(item);
    if (input.need.floor !== item.expectedFloor) invalid(session.line, `step ${index + 1} expected floor mismatch`);
    const measured = measureContext(input);
    const dynamic = (arm: string) => {
      const rejected = new Map<string, string>();
      const routes = select({ ...input, previous: previous[arm],
        reject: (key, reason) => rejected.set(key, reason) }, measured);
      const snapshot = {
        routes: routes.map(route => ({
          key: route.key, effort: route.effort, tier: route.tier, score: route.score,
          outputFit: route.outputFit, outputLimit: route.outputLimit, expectedUsd: route.expectedUsd,
          retained: route.retained ?? null, dimensions: route.dimensions,
          quota: { mode: route.quota.mode, admitted: route.quota.admitted, score: route.quota.score,
            remaining: route.quota.remaining ?? null, resetsAt: route.quota.resetsAt ?? null,
            credentialId: route.quota.credentialId ?? null },
        })),
        rejected: [...rejected.entries()].sort(([a], [b]) => a.localeCompare(b)),
      };
      const route = routes[0];
      if (!route) { previous[arm] = undefined; return { result: { selected: null, effort: null, blocked: true }, snapshot }; }
      previous[arm] = { key: route.key, held: previous[arm]?.key === route.key ? previous[arm]!.held + 1 : 0, effort: route.effort };
      return { result: { selected: route.key, effort: route.effort, blocked: false }, snapshot };
    };
    const baseDynamic = dynamic("base");
    const candidateDynamic = dynamic("candidate");
    if (!isDeepStrictEqual(baseDynamic.snapshot, candidateDynamic.snapshot)) {
      invalid(session.line, `step ${index + 1} selector parity mismatch`);
    }
    const rotate = rotationRoute(rotationOrder, rotationKey, select(input, measured));
    if (rotate) rotationKey = rotate.key;
    steps.push([
      { ...baseDynamic.result, floor: input.need.floor, observed_path_only: false },
      { ...candidateDynamic.result, floor: input.need.floor, observed_path_only: false },
      { ...fixedResult(economy, measured, item, select), floor: input.need.floor, observed_path_only: false },
      { ...fixedResult(capable, measured, item, select), floor: input.need.floor, observed_path_only: false },
      { ...(rotate ? { selected: rotate.key, effort: rotate.effort, blocked: false }
        : { selected: null, effort: null, blocked: true }), floor: input.need.floor, observed_path_only: false },
    ]);
  }
  const names = ["base", "candidate", "fixed-economy", "fixed-capable", "rotation"];
  const base = steps.map(row => row[0]!);
  for (const armIndex of [1, 2, 3, 4]) {
    let diverged = false;
    for (const [index, row] of steps.entries()) {
      const current = row[armIndex]!;
      if (current.selected !== base[index]!.selected || current.effort !== base[index]!.effort) diverged = true;
      current.observed_path_only = diverged;
    }
  }
  const arms: Arm[] = names.map((arm, index) => ({
    arm, steps: steps.map(row => row[index]!), resolution: null,
  }));
  return { id: session.id, arms };
}

export function runReplay(sessions: readonly Session[], replaySeed: number, select: ReplaySelector = selectRoutes) {
  return sessions.map(session => runSession(session, replaySeed, select));
}

function percentile(samples: number[], fraction: number) {
  return Number(samples[Math.ceil(fraction * samples.length) - 1]!.toFixed(3));
}

if (import.meta.main) {
  const args = parseArgs({ options: {
    mode: { type: "string", default: "replay" },
    input: { type: "string" },
    seed: { type: "string", default: "42" },
  } }).values;
  const inputPath = args.input;
  const seed = Number(args.seed);
  if (args.mode !== "replay" || !inputPath || !Number.isInteger(seed)) {
    throw new Error("Use --mode replay, an input file, and an integer --seed. This benchmark never calls a provider.");
  }
  const parsedSessions = readSessions(inputPath);
  const timings = [100, 1000].map(count => {
    const { list: candidates, policy: largePolicy } = build(count);
    const context = contextFor("edit", "Fix a typo");
    const need = deriveCall(context);
    const now = Date.UTC(2026, 0, 1);
    const windows: QuotaWindow[] = [5, 24, 168].map(hours => ({
      scope: { provider: "replay" }, fetchedAt: now, remaining: .6,
      durationMs: hours * 3_600_000, resetsAt: now + hours * 3_600_000, exhausted: false,
    }));
    const input = { policy: largePolicy, candidates, context, need, tokenizer,
      quota: (candidate: (typeof candidates)[number]) => quotaFor(windows,
        { provider: candidate.model.provider, modelId: candidate.model.id }, now, largePolicy.providers.replay!) };
    const measured = measureContext(input);
    for (let i = 0; i < 10; i++) { measureContext(input); selectRoutes(input, measured); }
    const preparation = Array.from({ length: 50 }, () => {
      const start = performance.now(); measureContext(input); return performance.now() - start;
    }).sort((a, b) => a - b);
    const ranking = Array.from({ length: 50 }, () => {
      const start = performance.now(); selectRoutes(input, measured); return performance.now() - start;
    }).sort((a, b) => a - b);
    return { candidates: count, preparation: { p50Ms: percentile(preparation, .5), p95Ms: percentile(preparation, .95) },
      ranking: { p50Ms: percentile(ranking, .5), p95Ms: percentile(ranking, .95) } };
  });
  const sessions = runReplay(parsedSessions, seed);
  console.log(JSON.stringify({ seed, sessions, timings }));
}
