import { Effort } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { Policy } from "../core/policy";
import { AUTO_API_PREFIX, AUTO_MODEL_ID, AUTO_PROVIDER, isAuto } from "./model";
import type { InferenceRouter } from "./router";

export function installRouting(pi: ExtensionAPI, router: InferenceRouter) {
  const api = `${AUTO_API_PREFIX}${crypto.randomUUID()}`;
  let published: Policy["aliasHint"];
  const publish = (limits: Policy["aliasHint"]) => {
    if (!limits) return false;
    if (published?.contextWindow === limits.contextWindow && published.maxTokens === limits.maxTokens) return false;
    pi.registerProvider(AUTO_PROVIDER, {
      api, baseUrl: "https://omp-auto-model.invalid/", apiKey: "unused-by-extension",
      models: [{ id: AUTO_MODEL_ID, name: "Auto", reasoning: true, input: ["text", "image"],
        thinking: { mode: "effort", efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max] },
        ...limits, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple: (model, context, options) => router.stream(model, context, options),
    });
    published = limits;
    return true;
  };
  // The host may restore or resolve the alias before it emits session_start.
  try { publish(router.store.read().policy.aliasHint); } catch { /* The configuration command reports invalid policy. */ }
  pi.on("session_start", (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    router.setStatusSink(text => ctx.ui.setStatus(AUTO_PROVIDER, text));
    router.setHistoryNotice(ctx.hasUI ? text => ctx.ui.notify(text, "info") : undefined);
  });
  pi.on("session_switch", (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    router.resetIntent();
    router.setStatusSink(text => ctx.ui.setStatus(AUTO_PROVIDER, text));
    router.setHistoryNotice(ctx.hasUI ? text => ctx.ui.notify(text, "info") : undefined);
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (ctx.agent.kind === "main" && isAuto(ctx.model)) return { action: "stop" };
  });
  pi.on("session_compact", (_event, ctx) => {
    if (ctx.agent.kind === "main" && isAuto(ctx.model)) router.compact();
  });
  pi.on("before_subagent_spawn", (event, ctx) => {
    if (ctx.agent.kind !== "main" || !isAuto(ctx.model)) return;
    const physical = event.patterns.filter(pattern => !isAuto(ctx.models.resolve(pattern)));
    if (physical.length === event.patterns.length) return;
    return physical.length ? { model: physical } : { block: true, reason: "Choose a physical model for the subagent role." };
  });
  pi.on("session_tree", (event, ctx) => {
    if (ctx.agent.kind === "main" && event.newLeafId !== event.oldLeafId) router.resetIntent();
  });
  return publish;
}
