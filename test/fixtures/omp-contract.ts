import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  Effort,
  streamSimple,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { z, type ExtensionAPI, type ExtensionContext, type ProviderConfig, type ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { findScopedSettings, type Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getModelMatchPreferences, resolveAllowedModels } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgPrewalkAuto, cfgPrewalkEnabled } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { AUTO_API_PREFIX, AUTO_MODEL_ID, AUTO_PROVIDER } from "../../src/host/model";

export const A = "contract-a";
export const B = "contract-b";
export const ALIAS = AUTO_PROVIDER;
export const CALL_ID = "call_contract_7";
const TOOL = "contract_effect";
const key = (model: Model) => `${model.provider}/${model.id}`;
const usage = {
  input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const modelConfig = (id: string, contextWindow: number, maxTokens: number): ProviderModelConfig => ({
  id, name: id, reasoning: true, input: ["text", "image"],
  thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] }, contextWindow, maxTokens, cost: usage.cost,
});
const message = (model: Model, fields: Partial<AssistantMessage>): AssistantMessage => ({
  role: "assistant", provider: model.provider, api: model.api, model: model.id, content: [],
  usage, stopReason: "stop", timestamp: Date.now(), ...fields,
});

export function contract(dir: string, scenario = "continuity", allowed = [A, B], beforeSendA?: (call: number) => Promise<void>,
  fixtureAlias = true, fits?: (model: Model, context: Context) => boolean): (pi: ExtensionAPI) => void {
  const trace = (entry: Record<string, unknown>) => appendFileSync(join(dir, "trace.jsonl"), `${JSON.stringify(entry)}\n`);
  const sessions = new Map<string, { ctx: ExtensionContext; settings: Settings; busy: boolean }>();
  const handoff = scenario.startsWith("handoff-");
  const fault = ["quota", "mcp-quota", "partial", "transport-cut", "revoked", "auth-recovery", "account-cap", "forbidden", "server-no-retry"].includes(scenario);
  const outcome = scenario === "outcome-repair" || scenario === "outcome-clean" || scenario === "outcome-cross";
  const outcomeCross = scenario === "outcome-cross";
  const failedCheck = scenario === "failed-check" || scenario === "environment-check";
  const repeated = scenario === "duplicate-check" || scenario === "persistent-check";
  const effectTool = failedCheck || repeated || outcome ? "check" : TOOL;
  const withTool = fault || failedCheck || outcome || scenario === "invalid-call" || scenario === "continuity" || scenario === "herdr";
  let requestsA = 0;
  let outcomeSends = 0;
  let outcomeChecks = 0;
  // Custom API names, unlike model registries, are process-wide in OMP.
  const instance = crypto.randomUUID();
  return pi => {
    for (const [provider, window, output] of [[A, 32_768, 4_096], [B, 1_000_000, 131_072]] as const) {
      pi.registerProvider(provider, {
        baseUrl: `https://${provider}.invalid/`, apiKey: "fixture-only", api: `${provider}-stream-${instance}`,
        models: [modelConfig("shared", window, output)],
        streamSimple(model, context, options) {
          const stream = new AssistantMessageEventStream();
          const results = context.messages.filter(m => m.role === "toolResult");
          const calls = context.messages.flatMap(m => m.role === "assistant" ? m.content.flatMap(b => b.type === "toolCall" ? [b.id] : []) : []);
          trace({ event: "send", provider, id: options?.sessionId, role: options?.cursorRole, effort: options?.reasoning,
            maxTokens: options?.maxTokens, tools: context.tools?.map(t => t.name), calls, results: results.map(m => m.toolCallId) });
          if (scenario === "handoff-routed") {
            trace({ event: "history", provider, batch: context.messages.flatMap(m =>
              m.role === "assistant" ? m.content.filter(block => block.type === "toolCall") : []) });
          }
          const hit = provider === A ? ++requestsA : 0;
          const send = outcomeCross ? ++outcomeSends : hit;
          const outcomeCall = (() => {
            if (!outcome) return undefined;
            const write1 = { type: "toolCall", id: "outcome-w1", name: "write", arguments: { path: "effect.txt", content: "v1\n" } } as const;
            const check1 = { type: "toolCall", id: "outcome-c1", name: "check", arguments: {} } as const;
            const write2 = { type: "toolCall", id: "outcome-w2", name: "write", arguments: { path: "effect.txt", content: "v2\n" } } as const;
            const check2 = { type: "toolCall", id: "outcome-c2", name: "check", arguments: {} } as const;
            if (scenario === "outcome-clean") return results.length === 0 ? write1 : results.length === 1 ? check1 : undefined;
            return results.length === 0 ? write1 : results.length === 1 ? check1 : results.length === 2 ? write2
              : results.length === 3 ? check2 : undefined;
          })();
          const firstHandoff = handoff && hit === 1;
          // OMP can skip the unfinished-todo reminder while the side shell
          // is running. Drive the post-write turn with an explicit completion.
          const finishHandoff = fixtureAlias && handoff && results.at(-1)?.toolCallId === CALL_ID;
          const tool = outcomeCall ?? { type: "toolCall", id: firstHandoff ? "call_contract_todo" : finishHandoff ? "call_contract_done"
            : repeated ? `check-${results.length}` : CALL_ID,
            ...(scenario === "handoff-routed" ? { thoughtSignature: "opaque", rawBlock: "fixture-wire", customWireName: "fixture-custom" } : {}),
            name: firstHandoff || finishHandoff ? "todo" : handoff ? "write" : scenario === "herdr" ? "ask"
              : scenario === "mcp-quota" ? context.tools?.find(tool => tool.name.endsWith("_increment"))?.name ?? "missing_fixture_mcp"
              : effectTool,
            arguments: firstHandoff ? { op: "init", items: ["Write the fixture marker"] }
              : finishHandoff ? { op: "done", task: "Write the fixture marker" }
              : handoff ? { path: "effect.txt", content: "written once\n" }
              : scenario === "herdr" ? { html: '<form><p>Continue the contract?</p><label><input type="checkbox" name="confirm" checked> Continue</label></form>' } : {} } as const;
          const empty = message(model, { content: [] });
          void (async () => {
            if (send) await beforeSendA?.(send);
            if (handoff && provider === B) {
              await options?.onPayload?.({ fixture: true }, model, options.signal);
              trace({ event: "physical-dispatch", provider });
            }
            stream.push({ type: "start", partial: empty });
            if (scenario === "cancel" && provider === A) {
              const cancel = () => stream.push({ type: "error", reason: "aborted", error: message(model, { stopReason: "aborted" }) });
              if (options?.signal?.aborted) cancel();
              else options?.signal?.addEventListener("abort", cancel, { once: true });
            } else if (provider === A && hit === 2 && fault) {
              if (scenario === "transport-cut") {
                const partial = message(model, { content: [{ type: "thinking", thinking: "fixture thought" }] });
                stream.push({ type: "thinking_start", contentIndex: 0, partial });
                stream.fail(new DOMException("fixture transport stopped before terminal", "TimeoutError"));
                return;
              }
              if (scenario === "partial") stream.push({ type: "toolcall_start", contentIndex: 0, partial: message(model, { content: [tool] }) });
              const status = scenario === "auth-recovery" ? 401 : scenario === "account-cap" ? 429
                : scenario === "forbidden" ? 403 : scenario === "server-no-retry" ? 503 : 402;
              const resolved = (status === 401 || status === 403 || status === 429) && typeof options?.apiKey === "function"
                ? await options.apiKey({ lastChance: false, error: undefined }) : undefined;
              await options?.onResponse?.({
                status, headers: status === 503 ? { "x-should-retry": "false", "retry-after": "120" } : {},
                credentialId: typeof resolved === "object" ? resolved.credentialId : undefined,
              }, model, options.signal);
              stream.push({ type: "error", reason: "error", error: message(model, { stopReason: "error", errorStatus: status,
                errorMessage: status === 402 ? "fixture quota" : status === 429 ? "This account has reached its message rate limit. Your limit will reset in 20 hours."
                  : status === 403 ? "This account has reached its organization message rate limit. Your limit will reset in 20 hours."
                    : "fixture provider rejected request" }) });
            } else if (scenario === "truncated" && hit === 1) {
              stream.push({ type: "done", reason: "length", message: message(model, { stopReason: "length",
                content: [{ type: "text", text: "partial file" }] }) });
            } else if (outcomeCall) {
              const partial = message(model, { content: [outcomeCall] });
              stream.push({ type: "toolcall_start", contentIndex: 0, partial });
              stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: outcomeCall, partial });
              stream.push({ type: "done", reason: "toolUse", message: message(model, { stopReason: "toolUse", content: [outcomeCall] }) });
            } else if ((repeated && results.length < (scenario === "persistent-check" ? 3 : 2)) ||
                       (handoff && provider === A && hit <= 2) || finishHandoff ||
                       (provider === A && hit === 1 && withTool && results.length === 0)) {
              const partial = message(model, { content: [tool] });
              stream.push({ type: "toolcall_start", contentIndex: 0, partial });
              stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: tool, partial });
              stream.push({ type: "done", reason: "toolUse", message: message(model, { stopReason: "toolUse", content: [tool] }) });
            } else {
              stream.push({ type: "done", reason: "stop", message: message(model, { content: [{ type: "text", text: `Finished on ${provider}` }] }) });
            }
          })().catch(error => {
            trace({ event: "fixture-error", error: String(error) });
            stream.push({ type: "error", reason: "error", error: message(model, { stopReason: "error", errorMessage: "fixture callback failed" }) });
          });
          return stream;
        },
      });
    }
    pi.registerTool({
      name: effectTool, label: "Contract effect", description: "Record one local effect",
      parameters: scenario === "invalid-call" ? z.object({ key: z.string() }) : z.object({}),
      loadMode: "essential", approval: "read",
      async execute(id) {
        trace({ event: "effect", id });
        if (scenario === "outcome-repair" || outcomeCross) {
          outcomeChecks++;
          if (outcomeChecks === 1) throw new Error("AssertionError: expected 2 got 1");
          return { content: [{ type: "text", text: "All checks passed" }], details: {} };
        }
        if (scenario === "outcome-clean") return { content: [{ type: "text", text: "All checks passed" }], details: {} };
        if (scenario === "environment-check") throw new Error("spawn vitest ENOENT");
        if (failedCheck) throw new Error("Expected the second distinct number, got a duplicate.");
        if (scenario === "revoked") appendFileSync(join(dir, "revoked"), "");
        return { content: [{ type: "text", text: "effect recorded" }], details: {} };
      },
    });
    function bindSession(ctx: ExtensionContext) {
      const settings = findScopedSettings();
      const id = ctx.sessionManager.getSessionId();
      trace({ event: "session", id, kind: ctx.agent.kind, settings: !!settings, selected: ctx.model && key(ctx.model),
        ...(handoff && settings ? { prewalkEnabled: cfgPrewalkEnabled.get(settings), autoPrewalk: cfgPrewalkAuto.get(settings) } : {}) });
      if (settings) sessions.set(id, { ctx, settings, busy: false });
    }
    pi.on("session_start", (_event, ctx) => bindSession(ctx));
    pi.on("session_switch", (_event, ctx) => {
      sessions.clear();
      bindSession(ctx);
    });
    pi.on("session_shutdown", (_event, ctx) => { sessions.delete(ctx.sessionManager.getSessionId()); });
    pi.on("before_agent_start", (_event, ctx) => { trace({ event: "start", selected: ctx.model && key(ctx.model) }); });
    if (handoff) {
      pi.on("user_bash", event => { trace({ event: "side-bash", cwd: event.cwd }); });
      pi.on("tool_result", event => {
        if (event.toolName === "write" && !event.isError) trace({ event: "write-effect", id: event.toolCallId });
      });
      pi.on("context", (_event, ctx) => {
        const owner = sessions.get(ctx.sessionManager.getSessionId());
        const selection = ctx.sessionManager.getBranch().filter(entry => entry.type === "model_change").at(-1);
        if (!owner || ctx.agent.kind !== "main" || ctx.model?.provider !== B || selection?.role !== "prewalk") return;
        trace({ event: "external-handoff", provider: B, role: selection.role });
        if (scenario === "handoff-abort") ctx.abort();
      });
      if (scenario === "handoff-throw") {
        pi.on("before_provider_request", (_event, ctx) => {
          if (ctx.model?.provider !== B) return;
          trace({ event: "payload-throw", provider: B });
          throw new Error("Contract veto");
        });
      }
    }
    pi.on("turn_end", (event, ctx) => {
      const response = event.message;
      if (response.role !== "assistant") return;
      trace({ event: "turn", selected: ctx.model && key(ctx.model), provider: response.provider, model: response.model,
        usage: response.usage.output, stop: response.stopReason });
    });
    pi.on("auto_compaction_start", () => { trace({ event: "compact" }); });
    if (!fixtureAlias) return;
    const alias: ProviderConfig = {
      baseUrl: "https://omp-auto-model.invalid/", apiKey: "unused-by-extension", api: `${AUTO_API_PREFIX}${instance}`,
      models: [scenario === "resize" ? modelConfig(AUTO_MODEL_ID, 32_768, 4_096) : modelConfig(AUTO_MODEL_ID, 1_000_000, 131_072)],
      streamSimple(model, context, options) {
        const out = new AssistantMessageEventStream();
        const state = options?.sessionId && sessions.get(options.sessionId);
        trace({ event: "alias", id: options?.sessionId, role: options?.cursorRole, parent: options?.parentSessionId,
          maxTokens: options?.maxTokens, window: model.contextWindow });
        let last: AssistantMessage | undefined;
        const stop = (why: string) => {
          trace({ event: "stopped", why });
          out.push({ type: "error", reason: "aborted", error: {
            ...(last ?? message(model, { usage: { ...usage, input: 0, output: 0, totalTokens: 0 } })),
            stopReason: "aborted", errorMessage: `Contract stopped: ${why}`,
          } });
        };
        if (!state || state.busy || state.ctx.agent.kind !== "main" || options?.cursorRole !== "main" ||
            (options.parentSessionId !== undefined && options.parentSessionId !== options.sessionId) || state.ctx.model?.provider !== ALIAS) {
          stop("session identity");
          return out;
        }
        state.busy = true;
        void (async () => {
          try {
            const registry = state.ctx.modelRegistry;
            const dispatch = createSettingsAwareStreamFn(state.settings, streamSimple, { disableServerSideFallback: true });
            const hasResult = context.messages.some(m => m.role === "toolResult");
            const order = hasResult && (scenario === "continuity" || scenario === "herdr") ? [B, A] : [A, B];
            for (const provider of order) {
              if (options.signal?.aborted) return stop("cancelled");
              const candidates = await resolveAllowedModels(registry, state.settings, getModelMatchPreferences(state.settings));
              trace({ event: "scope", models: candidates.map(key).filter(k => /^(contract-|omp-auto-model\/)/.test(k)) });
              if (!candidates.some(m => key(m) === `${ALIAS}/auto`)) return stop("alias outside scope");
              const physical = candidates.find(m => m.provider === provider && m.id === "shared" && allowed.includes(provider));
              if (!physical || (provider === B && existsSync(join(dir, "revoked")))) continue;
              const destination = registry.fitContextWindow(physical, state.settings);
              if (fits && !fits(destination, context)) continue;
              // The host's normalizer is the identity for these two custom APIs.
              const forwarded: SimpleStreamOptions = {
                signal: options.signal, sessionId: options.sessionId, cursorRole: options.cursorRole,
                apiKey: registry.resolver(destination, options.sessionId), maxHttpAttempts: 1,
                reasoning: provider === A ? Effort.Low : Effort.High,
                maxTokens: Math.min(options.maxTokens ?? Infinity, model.maxTokens ?? 0, destination.maxTokens ?? 0),
              };
              const stream = await dispatch(destination, context, forwarded);
              let start: AssistantMessageEvent | undefined;
              let committed = false;
              for await (const event of stream) {
                if (event.type === "error") {
                  last = event.error;
                  trace({ event: "error", provider, status: last.errorStatus, committed });
                  if (options.signal?.aborted) return stop("cancelled");
                  if (committed || last.errorStatus !== 402) return stop("non-replayable failure");
                  break;
                }
                if (event.type === "start" && event.partial.content.length === 0) { start = event; continue; }
                if (!committed) {
                  committed = true;
                  if (start) out.push(start);
                }
                out.push(event);
                if (event.type === "done") return;
              }
            }
            stop("no authorized route");
          } catch (error) {
            // Exceptions in this synthetic contract must be inspectable, not silently counted as a policy veto.
            trace({ event: "fixture-error", error: String(error) });
            stop("fixture error");
          } finally {
            state.busy = false;
          }
        })();
        return out;
      },
    };
    pi.registerProvider(ALIAS, alias);
    if (scenario === "resize") {
      pi.registerCommand("contract-resize", {
        description: "Re-register and select the expanded alias",
        async handler(_args, ctx) {
          pi.registerProvider(ALIAS, { ...alias, models: [modelConfig(AUTO_MODEL_ID, 1_000_000, 131_072)] });
          const next = ctx.modelRegistry.find(ALIAS, AUTO_MODEL_ID);
          if (!next || !(await pi.setModel(next))) throw new Error("Cannot select the updated alias");
        },
      });
    }
  };
}

export default function activate(pi: ExtensionAPI): void {
  const dir = process.env.OMP_CONTRACT_DIR;
  if (!dir) throw new Error("OMP_CONTRACT_DIR is required");
  const scenario = process.env.OMP_CONTRACT_CASE;
  contract(dir, scenario, scenario?.startsWith("handoff-") ? [A] : [A, B], undefined, process.env.OMP_CONTRACT_PRODUCT !== "1")(pi);
}
