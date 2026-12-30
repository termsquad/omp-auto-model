import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { findScopedSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { judgeDestination } from "../host/judge";
import { capability } from "../core/capabilities";
import { rateBound } from "../core/pricing";
import { editAdvanced, settingsSummary } from "./advanced";
import { getSupportedStandardEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { searchSelect } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/search-select";
import { efforts, modelKeySchema, poolAllows, profiles, providerId, providerPolicySchema, type EffortChoice, type Policy } from "../core/policy";
import { allowedModels, chatCandidate, deriveAliasLimits, modelKey, modelOrigin, permittedCandidates, type Candidate, type ModelOrigin } from "../host/catalog";
import type { PolicySnapshot } from "../runtime/policy-store";
import {
  ObservationStore, OBSERVATION_MAX_ATTEMPTS, OBSERVATION_MAX_QUOTA, OBSERVATION_MAX_TASKS,
  OBSERVATION_RETENTION_DAYS, OBSERVATION_WARNING, type ObservationMode,
} from "../runtime/observations";
import { showStats } from "./stats";
import type { ShadowObserver } from "../host/shadow";
import { AUTO_MODEL_ID, AUTO_PROVIDER, isAuto } from "../host/model";
import type { InferenceRouter } from "../host/router";
import type { Model } from "@oh-my-pi/pi-ai";

interface ModelRow { key: string; provider: string; candidate?: Candidate; inScope: boolean }
const sanitize = (value: string) => value.replace(/\p{C}/gu, "");

function stateOf(row: ModelRow, policy: Policy): string {
  if (policy.models[row.key]?.enabled === false) return "Excluded";
  if (!row.candidate) return "Unavailable";
  if (!row.inScope) return "Blocked by OMP scope";
  const provider = policy.providers[row.provider];
  if (poolAllows(policy, row.key, row.candidate.coverage)) return "Selected";
  if (policy.models[row.key]?.enabled && row.candidate.coverage.planRate === "confirm-model" &&
      provider?.coverage === "capped-plan" && !policy.models[row.key]?.covered) return "Confirm coverage individually";
  if (policy.models[row.key]?.enabled && (provider?.billing === "metered" || provider?.allowOverage || provider?.budget?.maxUsd !== undefined)) {
    return row.candidate.coverage.rate ? "Rate approval required" : "Spending limit cannot be verified";
  }
  if (policy.models[row.key]?.enabled) return "Blocked by provider policy";
  return "Not selected";
}

function modelDetails(row: ModelRow, policy: Policy) {
  if (!row.candidate) return "Not available in OMP";
  const { model, coverage } = row.candidate;
  const levels = getSupportedStandardEfforts(model);
  const assessment = capability(model, levels.at(-1) ?? "native", policy.models[row.key]?.tier);
  const specialties = policy.models[row.key]?.specialties ?? assessment.specialties;
  return `${sanitize(model.name)} · ${coverage.pricing} · Tier ${assessment.tier} (${assessment.source})` +
    `${specialties?.length ? ` · ${specialties.join(", ")}` : ""} · ${model.contextWindow ?? "Unknown"} context · ${model.maxTokens ?? "Unknown"} output` +
    ` · ${levels.length ? levels.join("/") : "native effort"}`;
}

function askForModel(ctx: ExtensionCommandContext, title: string, rows: readonly ModelRow[], policy: Policy) {
  return searchSelect(ctx.ui, title, {
    noun: "models", debounceMs: 0,
    async search(query, cursor, signal) {
      signal.throwIfAborted();
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      const matches = rows.filter(row => {
        const haystack = `${row.key} ${row.candidate?.model.name ?? ""}`.toLowerCase();
        return terms.every(term => haystack.includes(term));
      });
      const from = cursor === undefined ? 0 : Number(cursor);
      const items = matches.slice(from, from + 25).map(row => ({
        label: `${stateOf(row, policy)} · ${row.key}`,
        description: modelDetails(row, policy),
        value: row,
      }));
      return { items, next: from + 25 < matches.length ? String(from + 25) : undefined };
    },
  });
}

function chooseModels(policy: Policy, rows: readonly ModelRow[], enabled: boolean) {
  for (const { key } of rows) {
    policy.models[key] = { ...policy.models[key], enabled };
    if (!enabled) {
      delete policy.models[key]!.rateConsent;
      delete policy.models[key]!.covered;
    }
  }
}

async function changeOne(ctx: ExtensionCommandContext, policy: Policy, row: ModelRow) {
  const option = await ctx.ui.select(`${row.key} · ${stateOf(row, policy)}`, ["Enable model", "Disable model", "Back"]);
  if (option !== "Enable model" && option !== "Disable model") return;
  const provider = policy.providers[row.provider];
  if (option === "Enable model" && (provider?.billing === "metered" || provider?.allowOverage)) {
    const rate = row.candidate?.coverage.rate;
    if (!rate || !row.candidate || row.candidate.coverage.originHash !== provider.originHash || !provider.budget?.maxUsd) {
      ctx.ui.notify("Auto cannot verify a spending limit for this model. Choose a covered model.", "warning");
      return;
    }
    const cap = Math.min(row.candidate.model.maxTokens!, policy.routing.outputTokenCap ?? Infinity);
    if (!await ctx.ui.confirm(`Allow paid requests to ${row.key}?`,
      `Standard text only. Confirm that all eligible accounts charge at most $${rate.input} input, $${rate.cacheRead} cached input and $${rate.output} output per million tokens, with no extras.\n` +
      `Up to $${rateBound(rate, cap)} per attempt at the current output limit, within $${provider.budget.maxUsd} per ${provider.budget.period}. This local budget is not a provider billing cap.`)) return;
    policy.models[row.key] = { ...policy.models[row.key], rateConsent: rate.fingerprint };
  }
  if (option === "Enable model" && provider?.billing === "subscription" &&
      (provider.coverage === "exact" || (provider.coverage === "capped-plan" && row.candidate?.coverage.planRate === "confirm-model"))) {
    if (!await ctx.ui.confirm("Confirm subscription coverage", `Is ${row.key} included with no extra charge on every eligible account?`)) return;
    policy.models[row.key] = { ...policy.models[row.key], covered: true };
  }
  chooseModels(policy, [row], option === "Enable model");
}

async function configureProvider(ctx: ExtensionCommandContext, policy: Policy, rows: readonly ModelRow[], id: string) {
  const origins = new Map<string, ModelOrigin>();
  for (const row of rows) {
    if (!row.candidate) continue;
    const origin = modelOrigin(row.candidate.model.baseUrl);
    if (origin) origins.set(sanitize(origin.label), origin);
  }
  const selected = await ctx.ui.select(`Authorize a destination for ${id}`, [...origins.keys()]);
  const origin = selected ? origins.get(selected) : undefined;
  if (!origin) return;
  const supportsPaid = rows.some(row => row.candidate?.coverage.originHash === origin.originHash && row.candidate.coverage.rate);
  const billing = await ctx.ui.select(`Billing for ${id}`, ["Included subscription", "Subscription with confirmed hard cap", "Per-model subscription coverage",
    ...(origin.local ? ["Local (no provider charges)"] : []), ...(supportsPaid ? ["Pay per use"] : [])]);
  if (!billing) return;
  const metered = billing === "Pay per use";
  const local = billing === "Local (no provider charges)";
  const capped = billing === "Subscription with confirmed hard cap";
  const previous = policy.providers[id];
  const sameOrigin = previous?.originHash === origin.originHash;
  let budget = sameOrigin && previous?.billing === (metered ? "metered" : local ? "local" : "subscription") ? previous.budget : undefined;
  if (metered) {
    const usd = await ctx.ui.input("Maximum USD per calendar month (UTC)", budget?.maxUsd?.toString() ?? "10");
    if (usd === undefined || !/^\d+(?:\.\d{1,6})?$/.test(usd) || !Number.isFinite(Number(usd)) || Number(usd) <= 0) {
      if (usd !== undefined) ctx.ui.notify("Enter a positive dollar limit with up to six decimal places.", "warning");
      return;
    }
    if (budget && (budget.period !== "month" || Number(usd) < budget.reserveUsd)) {
      ctx.ui.notify("Keep the existing period and reserves by editing the policy file instead.", "warning");
      return;
    }
    budget = { reserveUsd: 0, reserveFor: [], ...budget, period: "month", maxUsd: Number(usd) };
  }
  const reserve = await ctx.ui.select("Quota reserve", ["No reserve", "Prefer to keep a reserve", "Require verifiable remaining quota"]);
  if (!reserve) return;
  let reservePct = 0;
  if (reserve !== "No reserve") {
    const raw = await ctx.ui.input("Reserve percentage, 0 to 99", previous?.reservePct.toString() ?? "10");
    if (raw === undefined) return;
    reservePct = Number(raw);
    if (!/^\d+(?:\.\d+)?$/.test(raw) || !Number.isFinite(reservePct) || reservePct > 99) {
      ctx.ui.notify("Enter a percentage from 0 to 99.", "warning");
      return;
    }
  }
  if (!await ctx.ui.confirm(`Authorize ${id} for Auto?`, `${origin.label}\n${billing}${budget?.maxUsd === undefined ? "" : ` · Up to $${budget.maxUsd} per month`}\nConfirm that this billing policy applies to all OMP accounts eligible at this destination.`)) return;
  policy.providers[id] = providerPolicySchema.parse({
    ...(sameOrigin ? previous : {}), enabled: true, originHash: origin.originHash,
    billing: metered ? "metered" : local ? "local" : "subscription",
    coverage: capped ? "capped-plan" : billing === "Included subscription" ? "included" : "exact",
    hardCapConfirmed: capped, allowOverage: false, includeNewModels: false,
    budget, reservePct, reserveMode: reserve === "Require verifiable remaining quota" ? "strict" : "soft",
  });
  if (previous && (!sameOrigin || previous.billing !== policy.providers[id]!.billing || previous.coverage !== policy.providers[id]!.coverage)) {
    // A replacement origin never inherits consent for any individual model.
    for (const key of Object.keys(policy.models)) {
      if (key.startsWith(`${id}/`)) policy.models[key] = { ...policy.models[key], enabled: false, covered: false, rateConsent: undefined };
    }
  }
}

async function editProvider(ctx: ExtensionCommandContext, policy: Policy, rows: ModelRow[], id: string) {
  for (;;) {
    const provider = policy.providers[id];
    const toggle = provider?.enabled ? "Disable provider" : "Enable provider";
    const include = provider?.includeNewModels ? "Stop including new models" : "Include new covered models";
    const option = await ctx.ui.select(id, ["Search models", "Configure billing and destination", ...(provider ? [toggle, include] : []), "Enable all current models", "Disable all current models", "Back"]);
    if (!option || option === "Back") return;
    if (option === "Configure billing and destination") await configureProvider(ctx, policy, rows, id);
    else if (option === "Search models") {
      const row = await askForModel(ctx, id, rows, policy);
      if (row) await changeOne(ctx, policy, row);
    } else if (provider && option === toggle) provider.enabled = !provider.enabled;
    else if (provider && option === include) {
      if (provider.includeNewModels) provider.includeNewModels = false;
      else if (provider.billing === "subscription" && provider.coverage !== "exact" && !provider.allowOverage) {
        if (await ctx.ui.confirm(`Include new models from ${id}?`, "Only future models covered by this subscription can join. Current selections and exclusions stay as they are.")) {
          for (const row of rows) {
            if (policy.models[row.key]?.enabled === undefined) policy.models[row.key] = { ...policy.models[row.key], enabled: false };
          }
          provider.includeNewModels = true;
        }
      } else ctx.ui.notify("Choose an included subscription or confirm a hard cap before enabling new models.", "warning");
    } else {
      const enabled = option === "Enable all current models";
      const current = rows.filter(row => row.candidate);
      const change = current.filter(row => policy.models[row.key]?.enabled !== enabled).length;
      if (change && await ctx.ui.confirm(`${option} for ${id}?`, `${change} of ${current.length} models will change selection. This does not grant billing authorization.`)) chooseModels(policy, current, enabled);
    }
  }
}

export function installModelPool(pi: ExtensionAPI, router: InferenceRouter, shadow: ShadowObserver, publish: (limits: Policy["aliasHint"]) => boolean): void {
  const { store } = router;
  let previous: Model | undefined;
  pi.on("session_switch", () => { previous = undefined; });
  async function handle(args: string, ctx: ExtensionCommandContext) {
    const settings = findScopedSettings();
    if (!settings) { ctx.ui.notify("Cannot read OMP's model scope. Restart with omp-auto.", "error"); return; }
    let before: PolicySnapshot;
    try { before = store.read(); } catch {
      ctx.ui.notify(`Cannot read Auto Model policy. Check ${store.path} for invalid or duplicate values.`, "error");
      return;
    }
    const [command = "status", operation, ...rest] = args.trim().split(/\s+/).filter(Boolean);
    const renderLimits = (limits: Policy["aliasHint"]) => limits ? `${limits.contextWindow} context · ${limits.maxTokens} output` : "No authorized route";
    async function applyLimits(limits: Policy["aliasHint"]) {
      if (!limits) return;
      publish(limits);
      if (!isAuto(ctx.model) || !ctx.isIdle() || ctx.hasPendingMessages() ||
          (ctx.model?.contextWindow === limits.contextWindow && ctx.model?.maxTokens === limits.maxTokens)) return;
      const updated = ctx.modelRegistry.find(AUTO_PROVIDER, AUTO_MODEL_ID);
      if (!updated || !isAuto(updated) || !await pi.setModel(updated)) ctx.ui.notify("Limits are pending. Select Auto again to apply them.", "warning");
    }
    if (command === "config") {
      if (operation && (operation !== "reload" || rest.length)) { ctx.ui.notify("Use /auto config or /auto config reload.", "warning"); return; }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) { ctx.ui.notify("Wait for the current turn and queued messages before changing limits.", "warning"); return; }
      if (!operation && !ctx.hasUI) { ctx.ui.notify(`${store.path}\n${settingsSummary(before.policy).join("\n")}`, "info"); return; }
      const edited = structuredClone(before.policy);
      if (!operation && !await editAdvanced(ctx, edited, store.path)) return;
      const allowed = await allowedModels(ctx.modelRegistry, settings!);
      const pool = permittedCandidates(allowed.map(model => ctx.modelRegistry.fitContextWindow(model, settings!)), edited);
      edited.aliasHint = deriveAliasLimits(pool, edited);
      const impact = `${pool.length} eligible models · ${renderLimits(edited.aliasHint)}`;
      if (!operation && !await ctx.ui.confirm("Apply Auto settings?", `${impact}\n${settingsSummary(edited).join("\n")}`)) return;
      try {
        if (before.revision !== null || !operation) store.save(before, edited);
        await applyLimits(edited.aliasHint);
        ctx.ui.notify(`${operation ? "Configuration reloaded" : "Settings saved"}. ${impact}`, "info");
      } catch { ctx.ui.notify("Unable to apply Auto settings. Check the policy and run /auto config reload.", "warning"); }
      return;
    }
    if (command === "on" || command === "off") {
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("Wait for the current turn and queued messages before switching models.", "warning");
        return;
      }
      if (command === "off") {
        if (!isAuto(ctx.model)) return;
        const physical = previous && (await allowedModels(ctx.modelRegistry, settings)).find(model =>
          modelKey(model) === modelKey(previous!) && model.baseUrl === previous!.baseUrl && model.api === previous!.api);
        if (!physical || !await pi.setModel(physical)) ctx.ui.notify("Choose a physical model in /model to leave Auto.", "warning");
        else previous = undefined;
        return;
      }
      const scoped = await allowedModels(ctx.modelRegistry, settings);
      const limits = deriveAliasLimits(permittedCandidates(scoped.map(model => ctx.modelRegistry.fitContextWindow(model, settings)), before.policy), before.policy);
      if (!limits) { ctx.ui.notify("No authorized route. Configure providers and models in /auto models.", "warning"); return; }
      if (before.policy.aliasHint?.contextWindow !== limits.contextWindow || before.policy.aliasHint.maxTokens !== limits.maxTokens) {
        try { store.save(before, { ...before.policy, aliasHint: limits }); }
        catch { ctx.ui.notify("The model pool changed. Review it and run /auto on again.", "warning"); return; }
      }
      publish(limits);
      const alias = (await allowedModels(ctx.modelRegistry, settings)).find(model => isAuto(model) && model.id === AUTO_MODEL_ID);
      if (!alias) { ctx.ui.notify("Auto is outside OMP's enabled model scope. Include omp-auto-model/auto in /model.", "warning"); return; }
      if (!isAuto(ctx.model)) previous = ctx.model;
      if (!await pi.setModel(alias)) ctx.ui.notify("OMP could not select Auto. Check /model and try again.", "warning");
      else shadow.enabled = false;
      return;
    }
    if (command === "effort") {
      if (!isAuto(ctx.model)) { ctx.ui.notify("Select Auto before pinning effort.", "warning"); return; }
      if (operation === "auto" || efforts.some(effort => effort === operation)) {
        router.setEffort(operation as EffortChoice | "auto");
        ctx.ui.notify(`Auto effort: ${operation}.`, "info");
      } else ctx.ui.notify("Use /auto effort auto or choose a supported effort from off to max.", "warning");
      return;
    }
    if (command === "profile") {
      const profile = profiles.find(value => value === operation);
      if (profile === "custom" && !before.policy.customWeights) ctx.ui.notify("Set customWeights in the policy before selecting custom.", "warning");
      else if (profile) {
        try {
          store.save(before, { ...before.policy, profile });
          ctx.ui.notify(`Auto profile: ${profile}.`, "info");
        } catch { ctx.ui.notify("The policy changed before it could be saved. Run /auto profile again.", "warning"); }
      } else ctx.ui.notify(`Auto profile: ${before.policy.profile}.`, "info");
      return;
    }
    if (command === "judge") {
      if (operation === "off") {
        store.save(before, { ...before.policy, classifier: { ...before.policy.classifier, approvedModel: null, allowExcerpt: false } });
        ctx.ui.notify("Auto classification is local. OMP's own auxiliary settings are unchanged.", "info");
        return;
      }
      const model = resolveRoleChain("judge", settings, roleCandidatePool("judge", settings, ctx.modelRegistry))[0]?.model;
      const origin = model && judgeDestination(model, before.policy)?.origin;
      if (!model || !origin) {
        ctx.ui.notify("No eligible native judge. Check @judge in OMP and the provider's destination, hard cap and reserve in /auto models.", "warning");
        return;
      }
      if (!ctx.hasUI) { ctx.ui.notify("Use the interactive launcher to approve the judge.", "warning"); return; }
      if (!await ctx.ui.confirm(`Allow classification by ${modelKey(model)}?`,
        `Destination: ${origin.label}\nAuto sends structured task labels, not history or tool results. The judge shares the approved provider budget.`)) return;
      const allowExcerpt = await ctx.ui.confirm("Allow short redacted excerpts?", "Only approved task vocabulary from a new prompt is included. Files, secrets, private identifiers and tool results are never sent.");
      store.save(before, { ...before.policy, classifier: { ...before.policy.classifier,
        selector: "@judge", approvedModel: modelKey(model), originHash: origin.originHash, allowExcerpt } });
      ctx.ui.notify("Native classification approved. Use /auto judge off to return to local decisions.", "info");
      return;
    }
    if (command === "shadow") {
      if (operation === "on" && isAuto(ctx.model)) {
        ctx.ui.notify("Choose a physical model before enabling Shadow.", "warning");
        return;
      }
      if (operation === "on" || operation === "off") shadow.enabled = operation === "on";
      ctx.ui.notify(shadow.enabled ? "Shadow is on. OMP still chooses the model." : "Shadow is off.", "info");
      return;
    }
    if (command === "explain") {
      ctx.ui.notify(router.explain(), "info");
      return;
    }
    if (command === "learning") {
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("Wait for the current turn and queued messages before changing learning.", "warning");
        return;
      }
      if (operation !== undefined && operation !== "on" && operation !== "observe" && operation !== "off" &&
          operation !== "clear" || (operation !== undefined && rest.length)) {
        ctx.ui.notify("Use /omp-auto learning [on|observe|off|clear].", "warning");
        return;
      }
      if (ctx.sessionManager.getSessionFile() === undefined) {
        ctx.ui.notify(operation === undefined ? "Auto learning: session only"
          : "Local Auto history is unavailable in a session-only session.", "info");
        return;
      }
      if (operation === "clear" && !ctx.hasUI) {
        ctx.ui.notify("Deleting local history requires interactive confirmation.", "warning");
        return;
      }
      if (operation === "clear") {
        const confirmed = await ctx.ui.confirm("Delete local Auto history?",
          "Deletes metrics and learned preferences, not budgets or OMP sessions.");
        if (!confirmed) { ctx.ui.notify("Local Auto history was not deleted.", "info"); return; }
        if (!ctx.isIdle() || ctx.hasPendingMessages()) {
          ctx.ui.notify("Wait for the current turn and queued messages before changing learning.", "warning");
          return;
        }
      }
      let observation: ObservationStore | undefined;
      try {
        observation = new ObservationStore(store.directory);
        if (observation.unavailable) throw new Error("Local history is unavailable.");
        if (operation === "clear") {
          observation.clear();
          router.learningChanged();
          ctx.ui.notify("Local Auto history deleted.", "info");
          return;
        }
        if (operation === "on" || operation === "observe" || operation === "off") {
          observation.setMode(operation as ObservationMode);
          router.learningChanged();
          ctx.ui.notify(operation === "off" ? "Auto learning: off."
            : operation === "observe" ? "Auto learning: observe · local only · ranking unchanged"
              : "Auto learning: on · local only · ranking unchanged", "info");
          return;
        }
        const state = observation.state();
        ctx.ui.notify([`Auto learning: ${state.mode}`,
          `Retention: ${OBSERVATION_RETENTION_DAYS} days · up to ${OBSERVATION_MAX_TASKS} tasks, ${OBSERVATION_MAX_ATTEMPTS} attempts, ${OBSERVATION_MAX_QUOTA} quota samples`,
          "Local metadata only. No prompts saved. Actions: /omp-auto learning on · observe · off · clear"].join("\n"), "info");
      } catch {
        ctx.ui.notify(OBSERVATION_WARNING, "warning");
      } finally { observation?.close(); }
      return;
    }
    if (command === "feedback") {
      const action = operation;
      if (action !== "solved" && action !== "failed" && action !== "prefer" && action !== "avoid" && action !== "undo" || rest.length) {
        ctx.ui.notify("Use /omp-auto feedback solved|failed|prefer|avoid|undo.", "warning");
        return;
      }
      if (!ctx.isIdle() || ctx.hasPendingMessages() || !isAuto(ctx.model)) {
        ctx.ui.notify("No current Auto task to rate.", "info");
        return;
      }
      ctx.ui.notify(router.feedback(action), "info");
      return;
    }
    if (command === "stats") {
      if (rest.length || (operation !== undefined && operation !== "7d" && operation !== "30d" && operation !== "90d")) {
        ctx.ui.notify("Use /omp-auto stats [7d|30d|90d].", "warning");
        return;
      }
      const ready = () => {
        if (ctx.isIdle() && !ctx.hasPendingMessages()) return true;
        ctx.ui.notify("Wait for the current turn and queued messages before viewing stats.", "warning");
        return false;
      };
      if (!ready()) return;
      const scopeRevision = settings.revision;
      const scoped = await allowedModels(ctx.modelRegistry, settings);
      if (!ready()) return;
      if (settings.revision !== scopeRevision) {
        ctx.ui.notify("Model scope changed. Run /auto stats again.", "warning");
        return;
      }
      const candidates = permittedCandidates(scoped.map(model => ctx.modelRegistry.fitContextWindow(model, settings)), store.read().policy);
      await showStats(ctx, store.directory, operation, candidates);
      return;
    }
    if (command === "usage") {
      if (!operation) ctx.ui.notify(router.describeUsage(before.policy), "info");
      else if (operation !== "refresh" || rest.length) ctx.ui.notify("Use /auto usage or /auto usage refresh.", "warning");
      else if (!ctx.isIdle() || ctx.hasPendingMessages()) ctx.ui.notify("Wait for the current turn and queued messages before refreshing quota.", "warning");
      else try { ctx.ui.notify(await router.refreshUsage(), "info"); }
      catch { ctx.ui.notify("Unable to refresh quota. Check the Auto policy and try /auto usage refresh again.", "warning"); }
      return;
    }
    if (command === "help") {
      ctx.ui.notify("/auto on · off · models · config · profile · effort · judge · shadow · learning · stats · feedback · status · explain · usage", "info");
      return;
    }
    if (command === "status") {
      const selected = Object.values(before.policy.models).filter(model => model.enabled).length;
      const mode = isAuto(ctx.model) ? "AUTO" : shadow.enabled ? "SHADOW" : "Manual";
      const { aliasHint, profile, classifier } = before.policy;
      const active = isAuto(ctx.model) && ctx.model?.contextWindow && ctx.model.maxTokens
        ? { contextWindow: ctx.model.contextWindow, maxTokens: ctx.model.maxTokens } : undefined;
      const pending = active && (active.contextWindow !== aliasHint?.contextWindow || active.maxTokens !== aliasHint?.maxTokens);
      ctx.ui.notify([`${mode} · ${profile} · Selected in pool: ${selected}`, `Judge: ${classifier.approvedModel ?? "Local"}`,
        router.learningStatus(isAuto(ctx.model)),
        active ? `Active limits: ${renderLimits(active)}` : `Pool limits: ${renderLimits(aliasHint)}`,
        ...(pending ? [`Pending: ${renderLimits(aliasHint)}. Run /auto config reload.`] : []),
        active ? router.describeSelection() : `Current model: ${ctx.model ? modelKey(ctx.model) : "None"}`,
        "Run /omp-auto models to edit the pool."].join("\n"), "info");
      return;
    }
    if (command !== "models" && command !== "providers") {
      ctx.ui.notify("Use /omp-auto models, /omp-auto config, or /omp-auto status.", "warning");
      return;
    }
    const policy = structuredClone(before.policy);
    const scoped = await allowedModels(ctx.modelRegistry, settings);
    const inScope = new Set(scoped.map(modelKey));
    const byKey = new Map<string, ModelRow>();
    for (const model of ctx.modelRegistry.getAvailable()) {
      const candidate = chatCandidate(model);
      if (!candidate) continue;
      const previous = byKey.get(candidate.key);
      if (!previous || candidate.coverage.originHash === policy.providers[model.provider]?.originHash) {
        byKey.set(candidate.key, { candidate, key: candidate.key, provider: model.provider, inScope: inScope.has(candidate.key) });
      }
    }
    for (const key of Object.keys(policy.models)) {
      if (!byKey.has(key)) byKey.set(key, { key, provider: key.slice(0, key.indexOf("/")), inScope: false });
    }
    const rows = [...byKey.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    if (command === "models" && operation === "search") {
      const query = rest.join(" ").toLowerCase();
      ctx.ui.notify(rows.filter(row => `${row.key} ${row.candidate?.model.name ?? ""}`.toLowerCase().includes(query))
        .slice(0, 25).map(row => `${stateOf(row, policy)} · ${row.key} · ${modelDetails(row, policy)}`).join("\n") || "No matching models.", "info");
      return;
    }
    if (operation) {
      const id = rest[0] ?? "";
      const provider = providerId.safeParse(id).success ? policy.providers[id] : undefined;
      if (command === "models" && (operation === "enable" || operation === "disable") && modelKeySchema.safeParse(id).success && byKey.has(id)) {
        chooseModels(policy, [byKey.get(id)!], operation === "enable");
      } else if (command === "models" && (operation === "enable-all" || operation === "disable-all") && rest.includes("--confirm")) {
        const group = rows.filter(row => row.provider === id && row.candidate);
        if (!group.length) { ctx.ui.notify("No available models for this provider.", "warning"); return; }
        chooseModels(policy, group, operation === "enable-all");
      } else if (command === "providers" && provider && (operation === "disable" || operation === "enable")) {
        provider.enabled = operation === "enable";
      } else if (command === "providers" && provider && operation === "include-new" && rest.includes("--confirm") && (rest[1] === "on" || rest[1] === "off")) {
        if (rest[1] === "on" && provider.billing === "subscription" && provider.coverage !== "exact" && !provider.allowOverage) {
          for (const row of rows) {
            if (row.provider === id && policy.models[row.key]?.enabled === undefined) policy.models[row.key] = { ...policy.models[row.key], enabled: false };
          }
          provider.includeNewModels = true;
        } else if (rest[1] === "off") provider.includeNewModels = false;
        else { ctx.ui.notify("Authorize included subscription coverage first.", "warning"); return; }
      } else { ctx.ui.notify("Check the exact model or provider ID. Bulk changes and automatic inclusion require --confirm.", "warning"); return; }
    } else if (ctx.hasUI) {
      const groups = new Map<string, ModelRow[]>();
      for (const row of rows) {
        const group = groups.get(row.provider);
        if (group) group.push(row); else groups.set(row.provider, [row]);
      }
      for (;;) {
        const choices = new Map([...groups].map(([id, group]) => [
          `${id} · Selected: ${group.filter(row => policy.models[row.key]?.enabled).length} · Available in OMP: ${group.filter(row => row.candidate).length}`, id,
        ]));
        const option = await ctx.ui.select("Model pool", ["Search all models", ...choices.keys(), "Save changes", "Cancel"]);
        if (!option || option === "Cancel") return;
        if (option === "Save changes") {
          const changes = unionCount(Object.keys(before.policy.models), Object.keys(policy.models), key =>
            before.policy.models[key]?.enabled !== policy.models[key]?.enabled || before.policy.models[key]?.covered !== policy.models[key]?.covered ||
            before.policy.models[key]?.rateConsent !== policy.models[key]?.rateConsent,
          );
          if (await ctx.ui.confirm("Save model pool?", `${changes} model selection or coverage changes, plus any provider settings edited in this dialog.`)) break;
        } else if (option === "Search all models") {
          const row = await askForModel(ctx, "Search all models", rows, policy);
          if (row) await changeOne(ctx, policy, row);
        } else {
          const id = choices.get(option);
          if (id) await editProvider(ctx, policy, groups.get(id)!, id);
        }
      }
    } else { ctx.ui.notify("Open the interactive launcher to configure providers and coverage.", "warning"); return; }
    try {
      const current = await allowedModels(ctx.modelRegistry, settings);
      policy.aliasHint = deriveAliasLimits(permittedCandidates(current.map(model => ctx.modelRegistry.fitContextWindow(model, settings)), policy), policy);
      store.save(before, policy);
      await applyLimits(policy.aliasHint);
      ctx.ui.notify("Model pool saved.", "info");
    } catch (error) {
      ctx.ui.notify(error instanceof Error && error.name === "Error" ? error.message : "Unable to save the model pool. Check the policy and try again.", "error");
    }
  }
  const command = { description: "Configure Auto Model's authorized model pool", handler: handle };
  pi.registerCommand("omp-auto", command);
  try { if (store.read().policy.commandAlias === "auto") pi.registerCommand("auto", command); } catch { /* The canonical command reports invalid policy. */ }
}

function unionCount(left: string[], right: string[], changed: (key: string) => boolean): number {
  let result = 0;
  for (const key of new Set([...left, ...right])) if (changed(key)) result++;
  return result;
}
