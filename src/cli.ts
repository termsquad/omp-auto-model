#!/usr/bin/env bun
import { runCli } from "@oh-my-pi/pi-coding-agent/cli";
import { extractProfileFlags } from "@oh-my-pi/pi-coding-agent/cli/profile-bootstrap";
import { normalizeProfileName, profileOwningPath, resolveProfileEnv, setProfile } from "@oh-my-pi/pi-utils/dirs";
import { setProcessName } from "@oh-my-pi/pi-utils/process-name";
import { declareWorkerHostEntry, isWorkerHostSelector } from "@oh-my-pi/pi-utils/worker-host";

async function launch(argv: string[]) {
  const selector = argv.at(0);
  if (isWorkerHostSelector(selector)) {
    // OMP's CLI module dispatches automatically in worker threads.
    if (Bun.isMainThread) await runCli(argv);
    return;
  }
  const { argv: args, profile, resume, aliasName } = extractProfileFlags(argv);
  if (aliasName !== undefined) throw new Error("Use omp to manage shell aliases.");
  const owner = resume ? profileOwningPath(resume) : undefined;
  const requested = profile === undefined ? resolveProfileEnv(process.env.OMP_PROFILE, process.env.PI_PROFILE) : normalizeProfileName(profile);
  if (owner && requested && owner !== requested) throw new Error("The requested profile does not own this session file.");
  setProfile(owner ?? requested);
  declareWorkerHostEntry();

  // These SDK modules eagerly load the profile's environment. Keep them after setProfile.
  const { parseArgs, reportCliUsageError } = await import("@oh-my-pi/pi-coding-agent/cli/args");
  try {
    const parsed = parseArgs(args);
    if (parsed.help || parsed.version) return await runCli(args);
    // Herdr's installed OMP integration reports the engine as `omp`.
    setProcessName(process.env.HERDR_ENV === "1" ? "omp" : "omp-auto");
    if (argv.length === 1 && argv[0]?.startsWith("--resume=") && process.env.HERDR_ENV === "1") {
      if (!parsed.resume || process.env.PI_CONFIG_DIR || process.env.PI_CODING_AGENT_DIR || process.env.OMP_PROFILE || process.env.PI_PROFILE) {
        throw new Error("Refusing an implicit Herdr resume with an empty session or overridden profile. Pass an explicit approval mode.");
      }
      parsed.approvalMode = "always-ask";
      args.unshift("--approval-mode", "always-ask");
    }
    const { installGlobalProxyFetch } = await import("@oh-my-pi/pi-ai/utils/proxy");
    const { runRootCommand, settings } = await import("@oh-my-pi/pi-coding-agent");
    const { cfgStartupCheckUpdate, cfgUpdateAuto } = await import("@oh-my-pi/pi-coding-agent/modes/settings");
    const { registerLocalInferenceApi } = await import("@oh-my-pi/pi-coding-agent/tiny/local-inference-api");
    const { createLauncherSession } = await import("./host/session");
    installGlobalProxyFetch();
    registerLocalInferenceApi();
    await runRootCommand(parsed, args, {
      createAgentSession(options) {
        // The SDK is updated through this package, never by OMP's updater.
        cfgStartupCheckUpdate.override(settings, false);
        cfgUpdateAuto.override(settings, false);
        return createLauncherSession(options);
      },
    });
  } catch (error) {
    if (reportCliUsageError(error)) process.exit(2);
    throw error;
  }
}

launch(process.argv.slice(2)).catch(error => {
  console.error(`omp-auto: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
