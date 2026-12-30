import type { UsageReport } from "@oh-my-pi/pi-ai/usage";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { Policy, ProviderPolicy } from "../core/policy";
import { normalizeQuota, quotaFor, type QuotaWindow } from "../core/quota";
import type { Candidate } from "./catalog";

const cacheKey = (provider: string, origin: string) => `${provider}:${origin}`;
const empty: readonly QuotaWindow[] = [];

export class QuotaCache {
  #reports = new Map<string, { at: number; windows: readonly QuotaWindow[] }>();

  windows({ model, coverage }: Candidate): readonly QuotaWindow[] {
    return this.#reports.get(cacheKey(model.provider, coverage.originHash))?.windows ?? empty;
  }

  describe(policy: Policy, now = Date.now()): string {
    const lines: string[] = [];
    for (const [provider, grant] of Object.entries(policy.providers)) {
      if (!grant.enabled) continue;
      if (grant.billing === "metered" || grant.allowOverage) {
        const approved = Object.entries(policy.models).some(([key, config]) => key.startsWith(`${provider}/`) && config.enabled && config.rateConsent);
        lines.push(`${provider} · ${approved ? "Per-model rate approval required at dispatch" : "Spending limit cannot be verified"}`);
        if (!approved) continue;
      } else if (grant.billing === "subscription" && grant.budget?.maxUsd !== undefined) {
        lines.push(`${provider} · Spending limit cannot be verified for subscription credits`);
        continue;
      }
      if (grant.billing === "local") continue;
      const windows = this.#reports.get(cacheKey(provider, grant.originHash))?.windows ?? empty;
      let active = 0;
      let exhausted = 0;
      let unknown = 0;
      for (const window of windows) {
        if (window.remaining === undefined) { unknown++; continue; }
        const current = now - window.fetchedAt <= 300_000 && (window.resetsAt === undefined || window.resetsAt > now);
        if (current) active++;
        if (window.exhausted && (current || (window.resetsAt ?? 0) > now)) exhausted++;
      }
      const state = active ? `${active} current quota ${active === 1 ? "window" : "windows"}` : windows.length > unknown ? "Stale quota" : "Quota unknown";
      lines.push(`${provider} · ${state}${unknown ? ` · ${unknown} unknown` : ""}${exhausted ? ` · ${exhausted} exhausted` : ""} · ${grant.reservePct}% ${grant.reserveMode} reserve` +
        (grant.hardCapConfirmed && !grant.allowOverage ? " · Hard cap confirmed" : ""));
      for (const window of windows.slice(0, 5)) {
        const stale = now - window.fetchedAt > 300_000 || (window.resetsAt !== undefined && window.resetsAt <= now);
        const scope = window.scope.sharedGroup ? "shared" : window.scope.modelId ? "model" : window.scope.accountId ? "account" : "provider";
        const reset = window.resetsAt !== undefined && window.resetsAt <= 8.64e15 ? new Date(window.resetsAt).toISOString() : "unknown";
        const left = window.remaining === undefined ? "unknown" : `${(window.remaining * 100).toFixed(1)}% left`;
        const status = window.remaining === undefined ? "unverified" : stale ? "stale" : "confirmed";
        lines.push(`  OMP · ${scope} · ${status} · ${left} · reset ${reset}`);
      }
    }
    return lines.join("\n") || "No approved provider quota to show. Open /auto models to review your pool.";
  }

  rank(session: AgentSession, candidate: Candidate, reserve: ProviderPolicy, now: number, excluded?: ReadonlySet<number>) {
    const windows = this.windows(candidate);
    const { provider, id: modelId } = candidate.model;
    if (!windows.some(({ scope }) => scope.accountId !== undefined && (!scope.modelId || scope.modelId === modelId))) {
      return quotaFor(windows, { provider, modelId }, now, reserve);
    }
    const auth = session.modelRegistry.authStorage;
    const sticky = auth.sessions.sticky?.(provider, session.sessionId);
    const blocks = auth.limits.credentialBlocks(provider, session.sessionId, modelId);
    const access = candidate.model.accountAccess;
    let best: ReturnType<typeof quotaFor> | undefined;
    for (const row of auth.credentials.list(provider)) {
      if (excluded?.has(row.id) || row.disabledCause || row.credential.type !== "oauth" || !row.credential.accountId ||
          (sticky?.explicit && sticky.credentialId !== row.id) ||
          (access && !Object.hasOwn(access, row.credential.accountId)) ||
          !auth.sessions.permits(provider, session.sessionId, row.id) ||
          blocks.some(block => block.credentialId === row.id && (block.blockedUntilMs ?? 0) > now)) continue;
      const next = quotaFor(windows, { provider, modelId, accountId: row.credential.accountId }, now, reserve);
      if (!best || (next.admitted && (!best.admitted || next.score > best.score ||
          (next.score === best.score && row.id === sticky?.credentialId)))) {
        best = { ...next, credentialId: row.id };
      }
    }
    return best ?? quotaFor(windows, { provider, modelId }, now, reserve);
  }

  async update(session: AgentSession, candidates: readonly Candidate[], options: {
    refresh?: boolean; signal?: AbortSignal; stillAllowed: () => boolean;
    onSnapshot?: (candidate: Candidate, windows: readonly QuotaWindow[]) => void;
  }): Promise<{ supported: number; updated: number }> {
    const result = { supported: 0, updated: 0 };
    if (cfgOffline.get(session.settings)) return result;
    const { usage } = session.modelRegistry.authStorage;
    const byDestination = new Map<string, Candidate>();
    const now = Date.now();
    for (const candidate of candidates) {
      if (candidate.coverage.local || candidate.coverage.rate || !usage.providerFor(candidate.model.provider)) continue;
      const key = cacheKey(candidate.model.provider, candidate.coverage.originHash);
      if (!byDestination.has(key)) byDestination.set(key, candidate);
    }
    result.supported = byDestination.size;
    const due = [...byDestination].filter(([key]) => options.refresh || now - (this.#reports.get(key)?.at ?? -Infinity) >= 60_000);
    if (!due.length) return result;
    const deadline = AbortSignal.timeout(options.refresh ? 3_000 : 300);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    const ended = Promise.withResolvers<null>();
    const cancel = () => ended.resolve(null);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      for (let index = 0; index < due.length && !signal.aborted && options.stillAllowed(); index += 3) {
        await Promise.all(due.slice(index, index + 3).map(async ([key, candidate]) => {
          const { provider, baseUrl } = candidate.model;
          let reports: UsageReport[] | null = null;
          try {
            reports = await Promise.race([ended.promise, (async () => {
              if (options.refresh) await usage.invalidate(provider, signal);
              if (signal.aborted || !options.stillAllowed()) return null;
              return usage.reports({ provider, baseUrlResolver: () => baseUrl, background: !options.refresh, signal });
            })()]);
          } catch { /* Missing quota is not evidence that a plan is unlimited. */ }
          if (!options.stillAllowed()) return;
          if (reports === null) {
            this.#reports.set(key, { at: now, windows: this.#reports.get(key)?.windows ?? empty });
            return;
          }
          const windows = normalizeQuota(reports, Date.now());
          this.#reports.set(key, { at: now, windows });
          result.updated++;
          try { options.onSnapshot?.(candidate, windows); } catch { /* Observation is optional. */ }
        }));
      }
    } finally { signal.removeEventListener("abort", cancel); }
    return result;
  }
}
