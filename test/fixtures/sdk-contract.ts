import { Database } from "bun:sqlite";
import { countContextOverrun } from "@oh-my-pi/pi-agent-core/output-budget";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { loadExtensionFromFactory, loadExtensions, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { BashResult } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAgentSession, Settings } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createLauncherSession } from "../../src/host/session";
import { A, ALIAS, B, contract } from "./omp-contract";
import { interceptPrewalk } from "./prewalk-input";

export interface Entry {
  event: string;
  id?: string;
  role?: string;
  selected?: string;
  provider?: string;
  model?: string;
  effort?: string;
  maxTokens?: number;
  window?: number;
  calls?: string[];
  results?: string[];
  models?: string[];
  tools?: string[];
  usage?: number;
  committed?: boolean;
  status?: number;
  stop?: string;
  why?: string;
}

export function entries(dir: string): Entry[] {
  const path = join(dir, "trace.jsonl");
  return readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line) as Entry);
}

export async function sdk(scenario: string, opts: {
  scope?: readonly string[];
  allowed?: string[];
  model?: string;
  providerSessionId?: string;
  prompt?: string;
  launcher?: boolean;
  agentDir?: string;
  taskDepth?: number;
  spotlight?: boolean;
  autoThinking?: boolean;
  planYolo?: boolean;
  productRouter?: boolean;
  persist?: boolean;
  allowedMcp?: boolean;
  prewalkAuto?: "off" | "suggest" | "on" | "escalate";
  beforePrompt?: (session: AgentSession) => Promise<void>;
  onSendA?: (call: number, session: AgentSession) => Promise<void>;
  afterPrompt?: (session: AgentSession) => Promise<void>;
} = {}) {
  const dir = mkdtempSync(join(process.env.HOME!, "sdk-"));
  const authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
  const handoff = scenario.startsWith("handoff-");
  const settings = Settings.isolated({
    "models.noJudge": true, "models.noSpotlight": true, "spotlight.experiment.enabled": opts.spotlight ?? false,
    "prewalk.enabled": false, "prewalk.auto": opts.prewalkAuto ?? "off",
    "compaction.thresholdPercent": 80,
    ...(opts.autoThinking ? { "defaultThinkingLevel": "auto" } : {}),
    ...(opts.scope === undefined ? {} : { enabledModels: opts.scope }),
  });
  settings.setModelRole("default", opts.model ?? `${ALIAS}/auto`);
  const registry = new ModelRegistry(authStorage, join(dir, "models.yml"));
  const sessionManager = opts.persist ? SessionManager.create(dir, join(dir, "sessions")) : SessionManager.inMemory(dir);
  let session: AgentSession | undefined;
  let side: Promise<BashResult> | undefined;
  const beforeSendA = async (call: number) => {
    if (!session) throw new Error("SDK session did not initialize");
    await opts.onSendA?.(call, session);
    if (!handoff) return;
    const armAt = scenario === "handoff-late" ? 2 : 1;
    if (call === armAt) {
      const target = registry.find(B, "shared");
      if (!target || !session.armPrewalk(target)) throw new Error("Native Prewalk could not be armed");
    }
    if (call !== 1) return;
    const fifo = Bun.spawnSync(["mkfifo", "side-release"], { cwd: dir });
    if (fifo.exitCode !== 0) throw new Error(fifo.stderr.toString());
    const started = Promise.withResolvers<void>();
    side = session.executeBash("printf 'side started\n'; read -r line < side-release && printf 'side finished\n'",
      () => started.resolve(), { excludeFromContext: true });
    await Promise.race([started.promise, side.then(() => { throw new Error("Independent bash did not stay running"); })]);
  };
  const hostErrors: string[] = [];
  const notices: string[] = [];
  const notifications: string[] = [];
  const mcp = opts.allowedMcp ? new MCPManager(dir) : undefined;
  try {
    const mcpResult = await mcp?.connectServers({ fixture: {
      type: "stdio", command: process.execPath, args: [new URL("./mcp-stdio.ts", import.meta.url).pathname, join(dir, "mcp-effect.txt")],
    } }, {});
    if (mcpResult && mcpResult.tools.length === 0) throw new Error(`The stdio fixture did not mount: ${JSON.stringify([...mcpResult.errors])}`);
    const eventBus = new EventBus();
    const preloadedExtensions = await loadExtensions([], dir, eventBus);
    preloadedExtensions.extensions.push(await loadExtensionFromFactory(
      contract(dir, scenario, opts.allowed ?? [A, B], handoff || opts.onSendA ? beforeSendA : undefined, !opts.productRouter,
        scenario === "large" ? (model, context) => countContextOverrun(context, model, new Tokenizer(model)) === undefined : undefined),
      dir, eventBus, preloadedExtensions.runtime, `omp-contract:${sessionManager.getSessionId()}`,
    ));
    const create = opts.launcher ? createLauncherSession : createAgentSession;
    ({ session } = await create({
      cwd: dir, agentDir: opts.agentDir ?? dir, authStorage, modelRegistry: registry, settings, sessionManager, taskDepth: opts.taskDepth,
      agentId: sessionManager.getSessionId(), eventBus, preloadedExtensions,
      extensions: scenario === "handoff-input" ? [(pi: ExtensionAPI) => interceptPrewalk(pi, dir)] : [],
      suppressAutoPrewalk: scenario === "handoff-input",
      ...(opts.planYolo ? { planYolo: { target: registry.getAll()[0]! } } : {}),
      disableExtensionDiscovery: true,
      enableMCP: opts.allowedMcp ?? false, enableLsp: false, skipPythonPreflight: true, providerSessionId: opts.providerSessionId,
      ...(mcpResult ? { mcpManager: mcp, mcpTools: mcpResult.tools, toolNames: mcpResult.tools.map(tool => tool.name), autoApprove: true } : {}),
      ...(handoff ? { toolNames: ["write", "todo"], autoApprove: true } : {}),
      ...(scenario.startsWith("outcome-") ? { toolNames: ["write", "check"], autoApprove: true } : {}),
    }));
    await initializeExtensions(session, {
      reportSendError: error => { throw error; }, reportRuntimeError: error => { hostErrors.push(String(error)); },
      uiContext: { ...createNoOpUIContext(() => false), notify: message => notifications.push(message) },
    });
    session.addDisposer(session.subscribe(event => {
      if (event.type === "notice" && event.source === "omp-auto-model") notices.push(event.message);
    }));
    await opts.beforePrompt?.(session);
    const running = session.prompt(opts.prompt ?? "Run the routing fixture");
    if (scenario === "cancel") {
      const deadline = AbortSignal.timeout(2500);
      while (!entries(dir).some(e => e.event === "send")) {
        if (deadline.aborted) throw new Error("Fixture did not start a physical request");
        await Bun.sleep(5);
      }
      await session.abort();
    }
    await running;
    const release = side && Bun.spawn(["timeout", "2", "sh", "-c", "printf 'release\\n' > side-release"], { cwd: dir });
    const sideResult = await side;
    if (release) {
      release.kill();
      await release.exited;
    }
    await opts.afterPrompt?.(session);
    return { trace: entries(dir), model: session.model, messages: [...session.messages], sessionId: sessionManager.getSessionId(), sideResult, hostErrors, notices, notifications };
  } finally {
    await session?.dispose();
    await mcp?.disconnectAll();
    authStorage.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
