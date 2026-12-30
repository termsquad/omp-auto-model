import { Effort, type Context, type Model } from "@oh-my-pi/pi-ai";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import { policySchema } from "../src/core/policy";
import type { Tier } from "../src/core/decision";
import type { Candidate } from "../src/host/catalog";

export const originHash = "a".repeat(64);
export const limits = [32_768, 65_536, 200_000, 1_000_000];
const provider = { enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true, originHash };

export const build = (size: number) => {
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
export const tokenizer = (model: Model) => {
  let value = tokenizers.get(model);
  if (!value) { value = new Tokenizer(model); tokenizers.set(model, value); }
  return value;
};

export function contextFor(group: string, text: string): Context {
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
