import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { cfgPrewalkAuto, cfgPrewalkEnabled } from "@oh-my-pi/pi-coding-agent/session/settings";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { AUTO_PROVIDER, isAuto } from "./model";
import { installModelPool } from "../ui/model-pool";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { ShadowObserver } from "./shadow";
import { InferenceRouter } from "./router";
import { installRouting } from "./routing-extension";
import { duplicateInBatch, repeatedTool } from "../core/tool-loop";

const HANDOFF_NOTICE = "Auto stopped before an external model change. Select Auto or explicitly choose a physical model.";
const PLAN_YOLO_NOTICE = "Auto cannot run with --plan-yolo. Choose a physical model or restart without --plan-yolo.";

/** Decorate the native OMP factory, not the TUI, extension runner or provider dispatcher. */
export const createLauncherSession: typeof createAgentSession = async options => {
  if ((options?.taskDepth ?? 0) > 0 || options?.parentTaskPrefix) return createAgentSession(options);
  const agentDir = options?.agentDir ?? getAgentDir();
  const shadow = new ShadowObserver(agentDir);
  const router = new InferenceRouter(agentDir, options?.assertDispatchModel);
  const result = await createAgentSession({
    ...options,
    topLevelExtensions: [...(options?.topLevelExtensions ?? []), pi => {
      const publish = installRouting(pi, router);
      installModelPool(pi, router, shadow, publish);
    }],
  });
  const { session } = result;
  if (session.agentKind !== "main") return result;
  router.attach(session);

  const { agent, sessionManager: manager, settings } = session;
  let overrides: {
    enabled: unknown;
    auto: unknown;
    sessionId: string;
    disarming?: Promise<void>;
  } | undefined;
  let departure: { sessionId: string; leaf: string | null } | undefined;

  function disarmPending(): Promise<void> | undefined {
    const active = overrides;
    if (!active || !session.getPrewalkState()) return;
    return active.disarming ??= (async () => {
      // The public setting listener coalesces changes within a microtask. OMP
      // leaves an existing arm alone on enable, then disarms on disable.
      if (!cfgPrewalkEnabled.get(settings)) {
        cfgPrewalkEnabled.override(settings, true);
        await Promise.resolve();
      }
      if (overrides !== active) return;
      cfgPrewalkEnabled.override(settings, false);
      await Promise.resolve();
    })().finally(() => { active.disarming = undefined; });
  }

  function suspendPrewalk() {
    if (!overrides) {
      overrides = {
        enabled: settings.ownOverrideValue(cfgPrewalkEnabled),
        auto: settings.ownOverrideValue(cfgPrewalkAuto),
        sessionId: session.sessionId,
      };
      cfgPrewalkAuto.override(settings, "off");
    }
    if (cfgPrewalkEnabled.get(settings)) cfgPrewalkEnabled.override(settings, false);
  }

  function restorePrewalk() {
    if (!overrides) return;
    const { enabled, auto } = overrides;
    overrides = undefined;
    if (typeof enabled === "boolean") cfgPrewalkEnabled.override(settings, enabled);
    else cfgPrewalkEnabled.clearOverride(settings);
    if (auto === "off" || auto === "suggest" || auto === "on" || auto === "escalate") cfgPrewalkAuto.override(settings, auto);
    else cfgPrewalkAuto.clearOverride(settings);
  }

  function selectionChanged() {
    if (isAuto(session.model)) {
      departure = undefined;
      suspendPrewalk();
    } else if (overrides) {
      departure = { sessionId: overrides.sessionId, leaf: manager.getLeafId() };
      restorePrewalk();
    }
  }
  selectionChanged();
  session.addDisposer(session.subscribe(event => {
    if (event.type === "model_changed") selectionChanged();
  }));

  function externalHandoff(): boolean {
    if (isAuto(session.model)) return false;
    // A lower-level model mutation may not emit model_changed.
    if (overrides?.sessionId === session.sessionId) return true;
    if (!departure || departure.sessionId !== session.sessionId) return false;
    // model_changed precedes the model_change receipt. Verify provenance before
    // permitting a physical send, including a manual reselect of the same target.
    for (let entry = manager.getLeafEntry(); entry && entry.id !== departure.leaf;
      entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
      if (entry.type !== "model_change") continue;
      if (entry.role === "prewalk" || entry.role === "fallback" || entry.resolvedModelIsFallback) return true;
      departure = undefined;
      return false;
    }
    return true;
  }

  session.addDisposer(agent.addBeforeModelCallHook((signal, context) => {
    if (isAuto(session.model)) {
      suspendPrewalk();
      return disarmPending();
    }
    if (overrides && overrides.sessionId !== session.sessionId) restorePrewalk();
    if (shadow.enabled) return shadow.observe(session, context, signal);
  }));

  const nativeBeforeTool = agent.beforeToolCall;
  const beforeTool: typeof nativeBeforeTool = async (ctx, signal) => {
    const native = await nativeBeforeTool?.(ctx, signal);
    if (native?.block || !isAuto(session.model)) return native;
    const call = native?.args ? { ...ctx.toolCall, arguments: native.args } : ctx.toolCall;
    if (duplicateInBatch(ctx.assistantMessage.content, call) || repeatedTool(ctx.context.messages, call) >= 2) {
      return { block: true, reason: "Auto skipped a repeated tool call. Use the previous result, change the input or finish the task." };
    }
    return native;
  };
  agent.beforeToolCall = beforeTool;
  session.addDisposer(() => {
    if (agent.beforeToolCall === beforeTool) agent.beforeToolCall = nativeBeforeTool;
  });

  // A tool or extension may arm Prewalk while a request is already in flight.
  // Recheck after the native post-tool handler, before OMP advances at turn end.
  const nativeAfterTool = agent.afterToolCall;
  const afterTool: typeof nativeAfterTool = async (context, signal) => {
    const output = await nativeAfterTool?.(context, signal);
    if (isAuto(session.model)) {
      await disarmPending();
      router.observeTool(context, output);
    }
    return output;
  };
  agent.afterToolCall = afterTool;
  session.addDisposer(() => {
    if (agent.afterToolCall === afterTool) agent.afterToolCall = nativeAfterTool;
  });

  session.addDisposer(agent.addBeforeModelCall(() => {
    const reason = session.planYoloConfigured && isAuto(session.model) ? PLAN_YOLO_NOTICE
      : externalHandoff() ? HANDOFF_NOTICE : undefined;
    if (!reason) return;
    session.emitNotice("warning", reason, AUTO_PROVIDER);
    return { stop: true, reason };
  }));
  // The gate receives context, not the captured model. Check the actual outer
  // destination too, in case another callback changes the selection after it.
  // SDK assertDispatchModel also checks model-picker candidates; a fence there
  // would incorrectly refuse a user's authorized switch away from Auto.
  const nativeStream = agent.streamFn;
  const guardedStream: typeof nativeStream = (model, context, options) => {
    if (!externalHandoff() && isAuto(model) === isAuto(session.model)) {
      return nativeStream(model, context, options);
    }
    session.emitNotice("warning", HANDOFF_NOTICE, AUTO_PROVIDER);
    const stream = new AssistantMessageEventStream();
    stream.push({ type: "error", reason: "aborted", error: {
      role: "assistant", provider: model.provider, api: model.api, model: model.id, content: [],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "aborted", errorMessage: HANDOFF_NOTICE, timestamp: Date.now(),
    } });
    return stream;
  };
  agent.streamFn = guardedStream;
  session.addDisposer(() => {
    if (agent.streamFn === guardedStream) agent.streamFn = nativeStream;
  });
  return result;
};
