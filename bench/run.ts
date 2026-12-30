import { parseArgs } from "node:util";
import { Effort, type Context, type Model } from "@oh-my-pi/pi-ai";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import { deriveCall, measureContext, selectRoutes, type CallNeeds, type Route, type Tier } from "../src/core/decision";
import { policySchema } from "../src/core/policy";
import { quotaFor } from "../src/core/quota";
import { RouteHistory } from "../src/core/history";
import type { Candidate } from "../src/host/catalog";

const args = parseArgs({ options: { mode: { type: "string", default: "replay" }, seed: { type: "string", default: "42" }, runs: { type: "string", default: "3" } } }).values;
const runs = Number(args.runs);
const seed = Number(args.seed);
if (args.mode !== "replay" || !Number.isInteger(runs) || runs < 1 || runs > 10 || !Number.isInteger(seed)) {
  throw new Error("Use --mode replay, an integer --seed, and --runs from 1 to 10. This benchmark never calls a provider.");
}
// Hand-labelled minimums, independent of the classifier under test.
const cases: Record<string, { floor: Tier; preferred?: Tier; prompts: string[] }> = {
  edit: { floor: 1, prompts: ["Fix a typo", "Rename the heading", "Format a comment", "Correct the errata", "Corrige una errata en el título"] },
  implementation: { floor: 2, prompts: ["Add a parser for an empty list", "Implement input validation", "Test insertion order", "Build an output formatter", "Implementa la unión de intervalos"] },
  validation: { floor: 2, prompts: [
    'Implementa un lector que lance Error("INVALID") si faltan columnas',
    "Replace a response formatter that returns {error:code}",
    "Write unit tests for an empty table",
    "Verifica los límites de duración",
  ] },
  recovery: { floor: 3, prompts: ["Debug a race in a transaction", "Fix a regression in the reader", "Debug an intermittent failure", "Investigate an error in rendering", "Investiga una regresión en el lector"] },
  architecture: { floor: 3, prompts: ["Design the architecture for a migration", "Plan a storage refactor", "Diseña una migración"] },
  preventive: { floor: 2, preferred: 3, prompts: [
    "Implement async search so a stale response cannot overwrite the latest result",
    "Verifica que los resultados tardíos no reemplacen los más recientes",
    "Implement shared work that aborts only when the last subscriber leaves",
    "Escribe pruebas para cancelar un consumidor sin interrumpir a los demás",
    "Implement an atomic transfer with rollback on failure",
    "Verifica un lote donde no se permite ningún cambio parcial",
    "Implement optimistic locking for two writers",
    "Implementa reservas concurrentes para la última plaza",
  ] },
  routineControls: { floor: 2, preferred: 2, prompts: [
    "Implement a formatter for duplicate deliveries and retries",
    "Build a dashboard that counts concurrent writes",
    "Write tests for a parser of atomic transaction identifiers",
    "Implementa un informe de respuestas tardías por hora",
    "Implementa un botón para cancelar una descarga",
    "Implement sorting a list of stale responses by date",
  ] },
  compound: { floor: 2, preferred: 3, prompts: [
    "Rename the form and implement atomic transfers without duplicate charges",
    "Implementa un informe de reservas. Además implementa reservas concurrentes",
    "Write tests for shared cancellation between subscribers and stale responses superseded by newer results",
    "Verifica el aislamiento entre usuarios y la copia profunda del estado",
  ] },
  passive: { floor: 2, preferred: 2, prompts: [
    "Build a filter for duplicate webhook deliveries in static logs",
    "Write tests for a table of concurrent updates from an export",
    "Implementa una vista de transferencias atómicas por día",
  ] },
  wording: { floor: 1, preferred: 1, prompts: [
    "Change only the label for atomic changes",
    "Edita el título de cobros duplicados",
  ] },
  preservedInput: { floor: 2, preferred: 3, prompts: [
    "Implement merge for intervals. Do not modify the input",
    "Implementa una función que combina objetos anidados sin mutar los originales",
  ] },
  retargeted: { floor: 2, preferred: 3, prompts: [
    "Haz lo mismo para los demás endpoints",
    "Now do the same for orders",
  ] },
  unavailable: { floor: 2, preferred: 2, prompts: ["Implement a CSV parser", "Implement validation for dates"] },
  invalidCall: { floor: 2, preferred: 3, prompts: ["Implement a CSV parser", "Implement validation for dates"] },
  critical: { floor: 4, prompts: ["Review credential rotation security", "Review irreversible permission changes", "Revisa permisos de escritura"] },
  vision: { floor: 2, prompts: ["Describe the image", "Check alignment in this image", "Find the misplaced label in this image", "Compare the two panels in this image"] },
  continued: { floor: 2, prompts: ["Implement the config loader", "Refactor the import pipeline", "Verify test coverage", "Debug a cache miss"] },
};
const originHash = "a".repeat(64);
const provider = { enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true, originHash };
const limits = [32_768, 65_536, 200_000, 1_000_000];
const build = (size: number) => {
  const models: Record<string, { enabled: boolean; tier: Tier; speed: number }> = Object.create(null);
  const list: Candidate[] = Array.from({ length: size }, (_, i) => {
    const tier = (i % 4 + 1) as Tier;
    const model: Model = {
      provider: "replay", id: `route-${i}`, name: `Replay ${i}`, api: "openai-completions", baseUrl: "https://replay.invalid",
      identity: { class: "unknown" }, compat: undefined,
      reasoning: true, thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] },
      input: tier >= 2 ? ["text", "image"] : ["text"], contextWindow: limits[tier - 1]!, maxTokens: limits[tier - 1]! / 16,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const key = `${model.provider}/${model.id}`;
    models[key] = { enabled: true, tier, speed: 1 / tier };
    return { key, model, coverage: { pricing: "included", local: false, originHash } };
  });
  return { list, policy: policySchema.parse({ version: 1, providers: { replay: provider }, models }) };
};
const tokenizers = new WeakMap<Model, Tokenizer>();
const tokenizer = (model: Model) => {
  let value = tokenizers.get(model);
  if (!value) { value = new Tokenizer(model); tokenizers.set(model, value); }
  return value;
};
const quota = () => ({ mode: "unknown" as const, admitted: true, score: .15 });
function contextFor(group: string, text: string): Context {
  if (group === "vision") return { messages: [{ role: "user", timestamp: 1, content: [
    { type: "text", text }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
  ] }] };
  const context: Context = { messages: [{ role: "user", content: text, timestamp: 1 }] };
  if (group === "retargeted") {
    context.messages.unshift({ role: "user", content: "Write tests to prevent duplicate payments", timestamp: 0 });
  }
  if (group === "unavailable" || group === "invalidCall") {
    const error = group === "unavailable" ? "spawn vitest ENOENT" : 'Validation failed for tool "read": missing path';
    context.messages.push({ role: "toolResult", toolName: group === "unavailable" ? "check" : "read",
      toolCallId: "attempt", timestamp: 2, isError: true, content: [{ type: "text", text: error }] });
  }
  if (group === "continued") context.messages.push(
    { role: "toolResult", toolName: "write", toolCallId: "w", content: [{ type: "text", text: "Fixture changed" }], isError: false, timestamp: 2 },
    { role: "toolResult", toolName: "test", toolCallId: "t", content: [{ type: "text", text: "Fixture verified" }], isError: false, timestamp: 3 },
    { role: "user", content: "Sí, continúa", timestamp: 4 },
  );
  return context;
}
const { list, policy } = build(8);
const inputCases = Object.entries(cases).flatMap(([group, { floor, preferred, prompts }]) =>
  prompts.map(prompt => ({ context: contextFor(group, prompt), floor, preferred, vision: group === "vision", prompt })));
const score = { autoSufficient: 0, fixedSufficient: 0, roundRobinSufficient: 0, autoExcess: 0, fixedExcess: 0 };
let position = seed >>> 0;
function tier(index: number) { return policy.models[list[index]!.key]!.tier!; }
for (let run = 0; run < runs; run++) {
  for (const { context, floor, preferred, vision, prompt } of inputCases) {
    const need = deriveCall(context);
    const selection = selectRoutes({ policy, context, need, candidates: list, quota, tokenizer })[0];
    if (need.floor !== floor || need.vision !== vision || !selection || selection.tier < floor || (vision && !selection.model.input.includes("image"))) {
      throw new Error(`Unexpected classification or insufficient route for: ${prompt}`);
    }
    if (preferred && selection.tier !== preferred) throw new Error(`Unexpected preventive route for: ${prompt}`);
    const target = preferred ?? floor;
    const baseline = position++ % list.length;
    score.autoSufficient++;
    score.roundRobinSufficient += Number(tier(baseline) >= target && (!vision || list[baseline]!.model.input.includes("image")));
    score.fixedSufficient++;
    score.autoExcess += selection.tier - target;
    score.fixedExcess += 4 - target;
  }
}
const story: Context = { messages: [{ role: "user", content: "Design the architecture for a migration", timestamp: 1 }] };
const steps = [
  ["read", false], ["edit", false], ["check", true], ["check", true], ["test", false], ["test", false],
] as const;
const replayPolicy = { ...policy, routing: { ...policy.routing, holdCalls: 1 } };
let previous: { key: string; held: number } | undefined;
const continuity: { stage: CallNeeds["stage"]; floor: Tier; model: string; effort: Route["effort"]; excess: number }[] = [];
for (let index = 0; index <= steps.length; index++) {
  const need = deriveCall(story);
  const routes = selectRoutes({ policy: replayPolicy, candidates: list, context: story, need, quota, tokenizer, previous });
  const selected = routes[0];
  if (!selected) throw new Error(`No sufficient route at ${need.stage}.`);
  continuity.push({ stage: need.stage, floor: need.floor, model: selected.key, effort: selected.effort, excess: selected.tier - need.floor });
  previous = { key: selected.key, held: previous?.key === selected.key ? previous.held + 1 : 0 };
  const action = steps[index];
  if (action) story.messages.push({ role: "toolResult", toolName: action[0], toolCallId: `fixture-${index}`,
    timestamp: index + 2, content: [{ type: "text", text: "Synthetic result" }], isError: action[1] });
}
if (!continuity.some((entry, index) => entry.stage === "recover" && entry.floor > (continuity[index - 1]?.floor ?? 0)) ||
    continuity.at(-1)?.stage !== "finish") throw new Error("The recovery replay did not escalate and return to finishing.");
const longContext: Context = { messages: [{ role: "user", content: "Review this file.\n" + " one two three four".repeat(12_000), timestamp: 1 }] };
const tokenAt = performance.now();
const longRoutes = selectRoutes({ policy, candidates: list, context: longContext, need: deriveCall(longContext), quota, tokenizer });
const longContextMs = Number((performance.now() - tokenAt).toFixed(3));
if (!longRoutes.length || longRoutes.some(route => route.model.contextWindow === limits[0])) throw new Error("Long replay ignored physical context limits.");
const timings = [100, 1000].map(count => {
  const { list, policy } = build(count);
  const { context } = inputCases[0]!;
  const need = deriveCall(context);
  const now = Date.UTC(2026, 0, 1);
  const windows = [5, 24, 168].map(hours => ({ scope: { provider: "replay" }, fetchedAt: now,
    remaining: .6, durationMs: hours * 3600000, resetsAt: now + hours * 3600000, exhausted: false }));
  const input = { policy, candidates: list, context, need, history: new RouteHistory(), tokenizer,
    quota: ({ model }: Candidate) => quotaFor(windows, { provider: model.provider, modelId: model.id }, now, policy.providers.replay!) };
  const at = performance.now();
  const measured = measureContext(input);
  const preparationMs = Number((performance.now() - at).toFixed(3));
  for (let i = 0; i < 10; i++) selectRoutes(input, measured);
  const samples = Array.from({ length: 50 }, () => {
    const start = performance.now();
    selectRoutes(input, measured);
    return performance.now() - start;
  }).sort((a, b) => a - b);
  return { candidates: count, preparationMs, p50Ms: Number(samples[24]!.toFixed(3)), p95Ms: Number(samples[47]!.toFixed(3)) };
});
console.log(JSON.stringify({ mode: "offline replay; sufficiency, not model quality", seed, cases: inputCases.length, runs, score, timings,
  continuity, longContext: { eligible: longRoutes.map(route => route.key), tokenizationAndSelectionMs: longContextMs },
  judge: { calls: 0, note: "The selector replay is local. Judge requests and limits are measured separately in the synthetic SDK contract." } }));
