import { inspectFixture, type InspectFixture } from "../test/fixtures/cli-contract";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const ansi = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

async function interactive(fixture: InspectFixture) {
  const child = Bun.spawn(fixture.command, { cwd: fixture.dir, env: fixture.env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  return await child.exited;
}

async function scripted(columns: number, fixture: InspectFixture) {
  const launch = fixture.command.map(quote).join(" ");
  const shell = `stty cols ${columns} rows 40 && test "$(stty size)" = "40 ${columns}" && exec ${launch}`;
  const child = Bun.spawn(["script", "-qfec", shell, "/dev/null"], {
    cwd: fixture.dir, env: fixture.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true,
  });
  const decoder = new TextDecoder();
  let output = "";
  let errors = "";
  const reader = (async () => {
    for await (const chunk of child.stdout) output += decoder.decode(chunk, { stream: true });
  })();
  const errorReader = (async () => {
    for await (const chunk of child.stderr) errors += new TextDecoder().decode(chunk, { stream: true });
  })();
  const plain = (from = 0) => output.slice(from).replace(ansi, "").replace(/\r/g, "").replace(/\s+/g, " ");
  const waitFor = async (pattern: RegExp, label: string, from = 0, timeout = 20_000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (pattern.test(plain(from))) return;
      if (child.exitCode !== null) {
        throw new Error(`Inspect TUI exited ${child.exitCode} while waiting for ${label} at ${columns} columns: ${plain(from).slice(-2_000)} ${errors}`);
      }
      await Bun.sleep(50);
    }
    throw new Error(`Inspect TUI missing ${label} response at ${columns} columns: ${plain(from).slice(-2_000)} ${errors}`);
  };
  const settle = async (quiet = 300) => {
    const start = Date.now();
    let length = output.length;
    let stableSince = start;
    while (Date.now() - start < 5_000) {
      await Bun.sleep(50);
      if (output.length !== length) {
        length = output.length;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= quiet) {
        return;
      }
    }
  };
  const send = (text: string) => {
    child.stdin.write(text);
    child.stdin.flush();
  };
  const step = async (input: string, pattern: RegExp, label: string) => {
    const from = output.length;
    send(input);
    await waitFor(pattern, label, from);
    await settle();
  };
  const stop = async () => {
    if (child.exitCode !== null) return;
    const signal = (name: "SIGTERM" | "SIGKILL") => {
      try { process.kill(-child.pid, name); }
      catch { try { child.kill(name); } catch { /* already exited */ } }
    };
    signal("SIGTERM");
    const stopped = await Promise.race([child.exited.then(() => true), Bun.sleep(2_000).then(() => false)]);
    if (!stopped) {
      signal("SIGKILL");
      await Promise.race([child.exited, Bun.sleep(2_000)]);
    }
  };
  let exited: number | undefined;
  try {
    await waitFor(/Auto >/, "startup");
    await settle();
    const prompt = output.length;
    send("Fix a typo\r");
    await waitFor(/Auto learns locally from usage metadata\. No prompts saved\. \/omp-auto learning/, "initial learning notice", prompt);
    await waitFor(/Finished on /, "assistant reply", prompt);
    await waitFor(/Auto >/, "idle prompt", prompt);
    await settle();
    await step("/auto explain\r", /Tier \d+ for floor \d+/, "explain");
    await step("/auto feedback solved\r", /Recorded task feedback: solved\./, "feedback");
    await step("/auto feedback undo\r", /Auto feedback undone\./, "feedback undo");
    await step("/auto learning observe\r", /Auto learning: observe · local only · ranking unchanged/, "learning observe");
    await step("/auto learning off\r", /Auto learning: off\./, "learning off");
    await step("/omp-auto stats\r", /Models & effort/, "stats menu");
    await step("\x1b[B\r", /1\. /, "stats model list");
    await step("\r", /First delta p50:/, "stats model detail");
    await step("\x1b", /1\. /, "Escape from stats detail");
    await step("\x1b", /Providers & quota/, "Escape to stats menu");
    await step("\x1b", /Auto >/, "Escape to editor");
    await step("/auto learning clear\r", /Delete local Auto history\?/, "clear cancellation dialog");
    await step("\x1b", /Local Auto history was not deleted\./, "clear cancellation");
    await step("/auto learning clear\r", /Delete local Auto history\?/, "clear confirmation dialog");
    await step("\r", /Local Auto history deleted\./, "clear confirmation");
    await step("/model contract-a/shared\r", /Session-only model: contract-a\/shared\./, "manual model selection");
    await step("/model omp-auto-model/auto\r", /Session-only model: omp-auto-model\/auto\./, "Auto model selection");
    send("\x03\x03");
    const result = await Promise.race([child.exited, Bun.sleep(10_000).then(() => "timeout" as const)]);
    if (result === "timeout") throw new Error(`Inspect TUI timed out at ${columns} columns`);
    exited = result;
    if (exited !== 0) throw new Error(`Inspect TUI exited with ${exited}: ${plain().slice(-2_000)} ${errors}`);
  } finally {
    if (exited === undefined) await stop();
    try { child.stdin.end(); } catch { /* already closed */ }
    await Promise.all([reader, errorReader]).catch(() => undefined);
  }
}

if (process.stdin.isTTY) {
  const fixture = inspectFixture(process.env.OMP_AUTO_INSPECT_BINARY);
  try { process.exitCode = await interactive(fixture); }
  finally { fixture.cleanup(); }
} else {
  for (const columns of [60, 100]) {
    const fixture = inspectFixture(process.env.OMP_AUTO_INSPECT_BINARY);
    try { await scripted(columns, fixture); }
    finally { fixture.cleanup(); }
  }
}
