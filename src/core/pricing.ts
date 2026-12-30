import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

export interface FixedRate {
  fingerprint: string;
  window: number;
  input: number;
  output: number;
  cacheRead: number;
}

// Only dated, standard-price Responses models. The user must confirm the rate
// ceiling for the account; a catalog price alone is never permission to buy.
const snapshots = ["gpt-4o-2024-05-13", "gpt-4o-2024-08-06", "gpt-4o-2024-11-20"];
export function fixedRate(model: Model): FixedRate | undefined {
  if (model.provider !== "openai" || model.api !== "openai-responses" || !snapshots.includes(model.id) ||
    model.baseUrl !== "https://api.openai.com/v1" || (model.requestModelId ?? model.id) !== model.id ||
    model.reasoning || model.omitMaxOutputTokens || model.priorityLane || model.serviceTiers?.length) return;
  const reference = getBundledModel(model.provider, model.id);
  if (!reference?.contextWindow || !reference.maxTokens || !model.maxTokens || model.maxTokens > reference.maxTokens ||
    reference.baseUrl !== model.baseUrl || reference.api !== model.api || reference.reasoning || reference.omitMaxOutputTokens) return;
  const { input, output, cacheRead, cacheWrite, longContext, timeBased } = model.cost;
  if (longContext || timeBased || cacheWrite !== 0 || !Number.isFinite(input) || input <= 0 || !Number.isFinite(output) ||
    output <= 0 || !Number.isFinite(cacheRead) || cacheRead < 0 || cacheRead > input || reference.cost.longContext || reference.cost.timeBased ||
    reference.cost.input !== input || reference.cost.output !== output || reference.cost.cacheRead !== cacheRead || reference.cost.cacheWrite !== 0) return;
  const window = reference.contextWindow;
  const fingerprint = new Bun.CryptoHasher("sha256").update(JSON.stringify([model.provider, model.id, model.api, model.baseUrl,
    window, reference.maxTokens, input, output, cacheRead, "standard-text-v1"])).digest("hex");
  return { fingerprint, window, input, output, cacheRead };
}

// Prices are USD per million tokens, i.e. microUSD per token. Reserve the
// entire physical window, never a tokenizer estimate or a user-reduced window.
export function rateBound(rate: FixedRate, limit: number) {
  return Math.ceil(rate.window * rate.input + limit * rate.output) / 1e6;
}
export function observedCharge(rate: FixedRate, message: AssistantMessage, limit: number): number | undefined {
  const { input, output, cacheRead, cacheWrite, totalTokens, orchestration, server } = message.usage;
  if (message.stopReason === "aborted" || message.stopReason === "error" || orchestration || server || cacheWrite !== 0 ||
    ![input, output, cacheRead].every(n => Number.isSafeInteger(n) && n >= 0) || input + cacheRead === 0 ||
    input + cacheRead > rate.window || output > limit || totalTokens !== input + output + cacheRead) return;
  return Math.ceil(input * rate.input + cacheRead * rate.cacheRead + output * rate.output) / 1e6;
}

export async function verifyMeteredRequest(target: RequestInfo | URL, init: RequestInit | undefined, id: string, limit: number) {
  const request = new Request(target, init);
  if (request.url !== "https://api.openai.com/v1/responses" || request.method !== "POST" || request.headers.has("content-encoding")) {
    throw new Error("Unverified paid transport");
  }
  // Check the final bytes after all host payload hooks. Return the same
  // immutable body to fetch so a hook cannot change the cap after validation.
  const bytes = await request.bytes();
  const body = JSON.parse(new TextDecoder().decode(bytes));
  if (body.model !== id || body.service_tier !== "default" || body.stream !== true || body.background || body.previous_response_id ||
    body.conversation || body.prompt || body.reasoning || !Number.isSafeInteger(body.max_output_tokens) ||
    body.max_output_tokens < 1 || body.max_output_tokens > limit || !Array.isArray(body.input) ||
    body.input.some((item: { content?: unknown }) => Array.isArray(item.content) && item.content.some(part =>
      part.type !== "input_text" && part.type !== "output_text")) ||
    (body.tools != null && (!Array.isArray(body.tools) || body.tools.some((tool: { type: string }) => tool.type !== "function")))) {
    throw new Error("Unverified paid payload");
  }
  return new Request(request.url, { method: "POST", headers: request.headers, signal: request.signal, body: bytes, redirect: "error" });
}
