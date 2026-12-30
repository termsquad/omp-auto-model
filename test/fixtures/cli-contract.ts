import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { A, ALIAS, B } from "./omp-contract";
import { entries } from "./sdk-contract";
import { modelOrigin } from "../../src/host/catalog";
import { policySchema } from "../../src/core/policy";
import { PolicyStore } from "../../src/runtime/policy-store";

function removeFixtureDirectory(dir: string): void {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
      return;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      if (code !== "ENOTEMPTY" && code !== "EBUSY" && code !== "EPERM") throw error;
      Bun.sleepSync(25);
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

export interface InspectFixture {
  dir: string;
  agentDir: string;
  command: string[];
  env: Record<string, string>;
  cleanup: () => void;
}

export function inspectFixture(launcher?: string): InspectFixture {
  const omp = process.env.OMP_CONTRACT_BINARY;
  if (!omp) throw new Error("Set OMP_CONTRACT_BINARY to the published OMP 19.8.15 executable");
  const dir = mkdtempSync(join(process.env.HOME!, "inspect-"));
  const agentDir = join(dir, "agent");
  try {
    const store = new PolicyStore(agentDir);
    store.save(store.read(), policySchema.parse({
      version: 1, aliasHint: { contextWindow: 1_000_000, maxTokens: 131_072 },
      providers: Object.fromEntries([A, B].map(id => [id, {
        enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true,
        originHash: modelOrigin(`https://${id}.invalid`)!.originHash,
      }])),
      models: { [`${A}/shared`]: { tier: 2, speed: .95, enabled: true }, [`${B}/shared`]: { tier: 3, speed: .1, enabled: true } },
    }));
  } catch (error) {
    try { removeFixtureDirectory(dir); } catch { /* Preserve the initialization failure. */ }
    throw error;
  }
  const executable = launcher ?? join(import.meta.dir, "../../src/cli.ts");
  return {
    dir, agentDir,
    command: [executable, "--cwd", dir, "--no-extensions", "--no-prewalk", "--no-skills", "--thinking=low",
      "--tools=contract_effect", "-e", join(import.meta.dir, "omp-contract.ts"), "--model", `${ALIAS}/auto`],
    env: { HOME: dir, PI_CODING_AGENT_DIR: agentDir, PATH: process.env.PATH ?? "/usr/bin:/bin", TERM: "xterm-256color",
      ...(process.env.LD_PRELOAD ? { LD_PRELOAD: process.env.LD_PRELOAD } : {}),
      OMP_SKIP_SETUP: "1", OMP_CONTRACT_DIR: dir, OMP_CONTRACT_CASE: "quota", OMP_CONTRACT_PRODUCT: "1" },
    cleanup: () => removeFixtureDirectory(dir),
  };
}

export function cli(scenario: string, args: string[] = [], launcher?: string) {
  const omp = process.env.OMP_CONTRACT_BINARY;
  if (!omp) throw new Error("Set OMP_CONTRACT_BINARY to the published OMP 19.8.15 executable");
  const dir = mkdtempSync(join(process.env.HOME!, "cli-"));
  const agentDir = join(dir, "agent");
  try {
    if (launcher) {
      const store = new PolicyStore(agentDir);
      store.save(store.read(), policySchema.parse({
        version: 1, aliasHint: { contextWindow: 1_000_000, maxTokens: 131_072 },
        providers: Object.fromEntries([A, B].map(id => [id, {
          enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true,
          originHash: modelOrigin(`https://${id}.invalid`)!.originHash,
        }])),
        models: { [`${A}/shared`]: { tier: 2, speed: .95, enabled: true }, [`${B}/shared`]: { tier: 3, speed: .1, enabled: true } },
      }));
    }
    const result = Bun.spawnSync({
      cmd: [launcher || omp, "--cwd", dir, "--no-session", "--no-extensions", "--no-prewalk", "--no-skills", "--thinking=low",
        "--tools=contract_effect", "-e", join(import.meta.dir, "omp-contract.ts"), "--model", `${ALIAS}/auto`,
        ...args, "-p", launcher ? "Fix a typo" : "Run the routing fixture"],
      cwd: dir,
      env: { HOME: dir, PI_CODING_AGENT_DIR: agentDir, PATH: process.env.PATH, TERM: "dumb",
        ...(process.env.LD_PRELOAD ? { LD_PRELOAD: process.env.LD_PRELOAD } : {}),
        OMP_SKIP_SETUP: "1", OMP_CONTRACT_DIR: dir, OMP_CONTRACT_CASE: scenario, OMP_CONTRACT_PRODUCT: launcher ? "1" : "0" },
      timeout: launcher ? 20_000 : 12_000,
    });
    const stdout = result.stdout.toString();
    const stderr = result.stderr.toString();
    try {
      return { status: result.exitCode, stdout, stderr, trace: entries(dir) };
    } catch (error) {
      throw new Error(`CLI produced no contract trace (exit ${result.exitCode}):\n${stdout}\n${stderr}`, { cause: error });
    }
  } finally {
    removeFixtureDirectory(dir);
  }
}

interface RpcFrame {
  type: string;
  id?: string;
  success?: boolean;
  data?: { agentInvoked?: boolean; cancelled?: boolean; output?: string };
}

type HandoffScenario = "handoff-abort" | "handoff-throw" | "handoff-input" | "handoff-transform"
  | "handoff-config" | "handoff-suppressed" | "handoff-new" | "handoff-prearmed" | "handoff-disarmed" | "handoff-flag";

export async function cliHandoff(scenario: HandoffScenario, launcher = false) {
  const omp = process.env.OMP_CONTRACT_BINARY;
  if (!omp) throw new Error("Set OMP_CONTRACT_BINARY to the published OMP 19.8.15 executable");
  const dir = mkdtempSync(join(process.env.HOME!, "cli-handoff-"));
  const configured = ["handoff-config", "handoff-suppressed", "handoff-new"].includes(scenario);
  const prearmed = scenario === "handoff-prearmed" || scenario === "handoff-disarmed";
  const flags = scenario === "handoff-flag" ? [`--prewalk-into=${B}/shared`]
    : scenario === "handoff-config" ? [] : ["--no-prewalk"];
  const agentDir = join(dir, "agent");
  const config = "prewalk:\n  enabled: false\n  auto: escalate\nupdate:\n  auto: true\n";
  const configFile = join(agentDir, "config.yml");
  if (launcher) {
    mkdirSync(agentDir);
    writeFileSync(configFile, config);
  }
  if (configured) {
    const path = join(dir, "prewalk.yml");
    writeFileSync(path, `prewalk:\n  enabled: true\n  into: ${B}/shared\n  auto: off\n`);
    flags.push("--config", path);
  }
  if (!launcher && scenario !== "handoff-abort" && scenario !== "handoff-throw") {
    flags.push("-e", join(import.meta.dir, "prewalk-input.ts"));
  }
  if (scenario === "handoff-transform") flags.push("-e", join(import.meta.dir, "prewalk-transform.ts"));
  const timeout = AbortSignal.timeout(launcher ? 20_000 : 10_000);
  const proc = Bun.spawn({
    cmd: [...(launcher ? [join(import.meta.dir, "../../src/cli.ts")] : [omp]),
      "--cwd", dir, "--mode=rpc", "--no-session", "--no-extensions", "--no-skills",
      "--approval-mode=yolo", "--thinking=low", "--tools=write,todo", "-e", join(import.meta.dir, "omp-contract.ts"),
      ...flags, "--model", prearmed ? `${A}/shared` : `${ALIAS}/auto`],
    cwd: dir,
    env: { HOME: dir, PI_CODING_AGENT_DIR: agentDir, PATH: process.env.PATH, TERM: "dumb",
      OMP_SKIP_SETUP: "1", OMP_CONTRACT_DIR: dir, OMP_CONTRACT_CASE: scenario },
    stdin: "pipe", stdout: "pipe", stderr: "pipe", signal: timeout,
  });
  const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const stderr = new Response(proc.stderr).text();
  const command = (type: string, id: string, body = {}) => {
    proc.stdin.write(`${JSON.stringify({ type, id, ...body })}\n`);
    proc.stdin.flush();
  };
  let buffer = "";
  let stage = "arming Prewalk through the native slash command";
  const frames: RpcFrame[] = [];
  async function until(predicate: (frame: RpcFrame) => boolean): Promise<RpcFrame> {
    for (;;) {
      const match = frames.find(predicate);
      if (match) return match;
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim()) frames.push(JSON.parse(line) as RpcFrame);
        continue;
      }
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`CLI RPC ended before expected frame: ${await stderr}\n${JSON.stringify(frames)}`);
      buffer += chunk.value;
    }
  }
  try {
    const fifo = Bun.spawnSync(["mkfifo", "side-release"], { cwd: dir });
    if (fifo.exitCode !== 0) throw new Error(fifo.stderr.toString());
    if (scenario === "handoff-new") {
      command("new_session", "new");
      const fresh = await until(frame => frame.type === "response" && frame.id === "new");
      if (!fresh.success || fresh.data?.cancelled) throw new Error(`New session rejected: ${JSON.stringify(fresh)}`);
    } else if (!configured && scenario !== "handoff-flag") {
      const prompts = scenario === "handoff-input"
        ? ["/prewalk", `/prewalk ${B}/shared`, `/prewalk restart ${ALIAS}/auto ${B}/shared`]
        : [scenario === "handoff-transform" ? "fixture shortcut" : `/prewalk ${B}/shared`];
      for (const [index, message] of prompts.entries()) {
        const id = `arm-${index}`;
        command("prompt", id, { message });
        const response = await until(frame => frame.type === "response" && frame.id === id);
        if (!response.success || response.data?.agentInvoked !== false) throw new Error(`Not handled locally: ${JSON.stringify(response)}`);
      }
    }
    if (prearmed) {
      command("set_model", "activate", { provider: ALIAS, modelId: "auto" });
      const activated = await until(frame => frame.type === "response" && frame.id === "activate");
      if (!activated.success) throw new Error(`Alias selection failed: ${JSON.stringify(activated)}`);
      if (scenario === "handoff-disarmed") {
        command("prompt", "disable", { message: "/prewalk off" });
        const disabled = await until(frame => frame.type === "response" && frame.id === "disable");
        if (!disabled.success || disabled.data?.agentInvoked !== false) throw new Error(`Disarm failed: ${JSON.stringify(disabled)}`);
      }
    }
    stage = "waiting for independent bash to start";
    const ready = Promise.withResolvers<void>();
    const watcher = watch(dir, (_event, file) => {
      if (file === "side-ready" && existsSync(join(dir, file))) ready.resolve();
    });
    try {
      const root = `'${dir.replaceAll("'", "'\\''")}'`;
      command("bash", "side", { command: `printf started > ${root}/side-ready; read -r line < ${root}/side-release && printf 'side finished\\n'`, excludeFromContext: true });
      const abort = () => ready.reject(timeout.reason);
      timeout.addEventListener("abort", abort, { once: true });
      try { await ready.promise; } finally { timeout.removeEventListener("abort", abort); }
    } finally {
      watcher.close();
    }
    stage = "waiting for the main prompt to finish";
    command("prompt", "main", { message: "Run the routing fixture" });
    await until(frame => frame.type === "agent_end");
    stage = "waiting for independent bash to settle";
    const release = Bun.spawn(["timeout", "2", "sh", "-c", "printf 'release\\n' > side-release"], { cwd: dir });
    let side: RpcFrame;
    try {
      side = await until(frame => frame.type === "response" && frame.id === "side");
      if (!side.success) throw new Error(`Independent RPC bash failed: ${JSON.stringify(side)}`);
    } finally {
      release.kill();
      await release.exited;
    }
    stage = "closing RPC and persisting the session";
    proc.stdin.end();
    while (!(await reader.read()).done) { /* Drain frames emitted during native disposal. */ }
    if (await proc.exited !== 0) throw new Error("RPC failed to shut down cleanly");
    return {
      trace: entries(dir), side: side.data, marker: readFileSync(join(dir, "effect.txt"), "utf8"),
      persistedPreferencesChanged: launcher && readFileSync(configFile, "utf8") !== config,
    };
  } catch (error) {
    proc.kill();
    await proc.exited;
    const trace = existsSync(join(dir, "trace.jsonl")) ? entries(dir) : [];
    const responses = frames.filter(frame => frame.type === "response");
    throw new Error(`CLI RPC failed while ${stage}:\n${await stderr}\n${JSON.stringify({ responses, trace, files: readdirSync(dir) })}`, { cause: error });
  } finally {
    await reader.cancel().catch(() => undefined);
    removeFixtureDirectory(dir);
  }
}
