import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { loadExtensionFromFactory, loadExtensions } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { Settings } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { policySchema } from "../../src/core/policy";
import { modelOrigin } from "../../src/host/catalog";
import { createLauncherSession } from "../../src/host/session";
import { PolicyStore } from "../../src/runtime/policy-store";
import { A, ALIAS, B, contract } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

for (const [scope, allowed, expected] of [
  [undefined, [B], [B]], [[], [B], [B]], [[], [], []],
  [[`${ALIAS}/auto`, `${A}/*`], [B], []], [[`${ALIAS}/auto`, `${A}/*`], [A], [A]],
  [[`${ALIAS}/auto`], [A, B], []],
] as const) {
  test(`SDK scope ${JSON.stringify(scope)} and pool ${JSON.stringify(allowed)}`, async () => {
    const { trace } = await sdk("plain", { scope, allowed: [...allowed] });
    if (scope === undefined || scope.length === 0) {
      expect(trace.find(e => e.event === "scope")?.models?.toSorted()).toEqual([`${A}/shared`, `${B}/shared`, `${ALIAS}/auto`].sort());
    }
    expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual([...expected]);
    expect(trace.filter(e => e.event === "fixture-error")).toEqual([]);
  });
}

function saveFixturePolicy(agentDir: string) {
  const store = new PolicyStore(agentDir);
  const provider = (id: string) => ({
    enabled: true, billing: "subscription" as const, coverage: "capped-plan" as const, hardCapConfirmed: true,
    originHash: modelOrigin(`https://${id}.invalid`)!.originHash,
    budget: { period: "day" as const, maxRequests: 10, reserveUsd: 0, reserveFor: [] },
  });
  store.save(store.read(), policySchema.parse({
    version: 1, routing: { switchMargin: .01, holdCalls: 0 },
    providers: { [A]: provider(A), [B]: provider(B) },
    models: { [`${A}/shared`]: { enabled: true, tier: 2, speed: .95 }, [`${B}/shared`]: { enabled: false, tier: 3, speed: .1 } },
  }));
}

async function withStatsSession(agentDir: string, run: (
  session: AgentSession, notifications: string[], resetSelect: () => void, hostErrors: string[],
) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(process.env.HOME!, "catalog-stats-"));
  const authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
  const settings = Settings.isolated({
    "models.noJudge": true, "models.noSpotlight": true, "prewalk.enabled": false, "prewalk.auto": "off",
    "compaction.thresholdPercent": 80,
  });
  settings.setModelRole("default", `${A}/shared`);
  const registry = new ModelRegistry(authStorage, join(dir, "models.yml"));
  const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
  const notifications: string[] = [];
  const hostErrors: string[] = [];
  let menuIndex = 0;
  const browseIndex = new Map<string, number>();
  const resetSelect = () => { menuIndex = 0; browseIndex.clear(); };
  const ui = {
    ...createNoOpUIContext(() => false),
    notify: (message: string) => { notifications.push(message); },
    select: async (title: string, options: string[]) => {
      if (title.startsWith("Auto stats ·")) {
        if (menuIndex === 0) { menuIndex++; return "Models & effort"; }
        if (menuIndex === 1) { menuIndex++; return "Providers & quota"; }
        menuIndex++;
        return "Back";
      }
      if (title === "Models & effort" || title === "Providers & quota") {
        const seen = browseIndex.get(title) ?? 0;
        browseIndex.set(title, seen + 1);
        return seen === 0 ? options.find(option => /^\d+\. /.test(option)) : "Back";
      }
      return "Back";
    },
  };
  const eventBus = new EventBus();
  let session: AgentSession | undefined;
  try {
    const preloadedExtensions = await loadExtensions([], dir, eventBus);
    preloadedExtensions.extensions.push(await loadExtensionFromFactory(
      contract(dir, "plain", [A, B], undefined, false), dir, eventBus, preloadedExtensions.runtime,
      `omp-contract:${sessionManager.getSessionId()}`,
    ));
    ({ session } = await createLauncherSession({
      cwd: dir, agentDir, authStorage, modelRegistry: registry, settings, sessionManager,
      agentId: sessionManager.getSessionId(), eventBus, preloadedExtensions,
      disableExtensionDiscovery: true, enableMCP: false, enableLsp: false, skipPythonPreflight: true,
    }));
    await initializeExtensions(session, {
      reportSendError: error => { throw error; },
      reportRuntimeError: error => { hostErrors.push(String(error)); },
      uiContext: ui,
    });
    await run(session, notifications, resetSelect, hostErrors);
  } finally {
    await session?.dispose();
    authStorage.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("stats resolve currently authorized names and mark revoked destinations opaquely via /auto stats", async () => {
  const agentDir = mkdtempSync(join(process.env.HOME!, "catalog-stats-"));
  try {
    await withStatsSession(agentDir, async (session, notifications, resetSelect, hostErrors) => {
      saveFixturePolicy(agentDir);
      await session.prompt("/auto on");
      await session.prompt("Fix a typo");
      const history = join(agentDir, "omp-auto-model", "history.sqlite");
      expect(existsSync(history)).toBe(true);
      const db = new Database(history, { readonly: true });
      const stored = db.query<{ model_id: string; provider_id: string }, []>(
        "SELECT model_id, provider_id FROM attempts WHERE purpose = 'main' ORDER BY ordinal LIMIT 1").get();
      db.close();
      expect(stored).toBeDefined();
      expect(stored!.model_id).toMatch(/^[a-f0-9]{64}$/);
      expect(stored!.provider_id).toMatch(/^[a-f0-9]{64}$/);
      expect(session.modelRegistry.find(A, "shared")).toBeDefined();

      notifications.length = 0;
      resetSelect();
      await session.prompt("/auto stats");
      const authorized = notifications.join("\n");
      expect(authorized).toContain("Auto stats · 30d");
      expect(authorized).toContain(`${A}/shared`);
      expect(authorized).toContain(A);

      const store = new PolicyStore(agentDir);
      const snapshot = store.read();
      const model = snapshot.policy.models[`${A}/shared`];
      expect(model?.enabled).toBe(true);
      const registry = session.modelRegistry;
      const getAvailable = registry.getAvailable;
      let revoked = false;
      registry.getAvailable = () => {
        const models = getAvailable.call(registry);
        if (!revoked) {
          store.save(snapshot, {
            ...snapshot.policy,
            models: { ...snapshot.policy.models, [`${A}/shared`]: { ...model!, enabled: false } },
          });
          revoked = true;
        }
        return models;
      };
      notifications.length = 0;
      resetSelect();
      try { await session.prompt("/auto stats"); }
      finally { registry.getAvailable = getAvailable; }
      expect(registry.find(A, "shared")).toBeDefined();
      const retired = notifications.join("\n");
      expect(retired).toContain("Auto stats · 30d");
      expect(retired).toContain(`Former model ${stored!.model_id.slice(0, 8)}`);
      expect(retired).toContain(`Former provider ${stored!.provider_id.slice(0, 8)}`);
      expect(retired).not.toContain(`${A}/shared`);
      expect(retired).not.toContain(A);
      expect(retired).not.toContain(stored!.model_id);
      expect(retired).not.toContain(stored!.provider_id);
      expect(hostErrors).toEqual([]);
    });
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
});
