import { inspectFixture } from "../test/fixtures/cli-contract";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const ansi = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

async function interactive(fixture: ReturnType<typeof inspectFixture>) {
  const child = Bun.spawn(fixture.command, { cwd: fixture.dir, env: fixture.env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  return await child.exited;
}

async function scripted(columns: number, fixture: ReturnType<typeof inspectFixture>) {
  const shell = `stty cols ${columns} rows 40 2>/dev/null || true; exec ${fixture.command.map(quote).join(" ")}`;
  const child = Bun.spawn(["script", "-qfec", shell, "/dev/null"], {
    cwd: fixture.dir, env: fixture.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const decoder = new TextDecoder();
  let output = "";
  const reader = (async () => {
    for await (const chunk of child.stdout) output += decoder.decode(chunk, { stream: true });
  })();
  const plain = () => output.replace(ansi, "").replace(/\r/g, "");
  const waitFor = async (pattern: RegExp, label: string, timeout = 20_000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (pattern.test(plain())) return;
      await Bun.sleep(50);
    }
    throw new Error(`Inspect TUI missing ${label} response at ${columns} columns`);
  };
  const send = (text: string) => {
    try { child.stdin.write(text); child.stdin.flush(); } catch { /* the TUI already exited */ }
  };
  const sendWait = async (command: string, pattern: RegExp, label: string) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      send(command);
      const start = Date.now();
      while (Date.now() - start < 4_000) {
        if (pattern.test(plain())) {
          await Bun.sleep(300);
          return;
        }
        await Bun.sleep(50);
      }
    }
    throw new Error(`Inspect TUI missing ${label} response at ${columns} columns`);
  };
  let exited: number | undefined;
  try {
    await waitFor(/Auto >/, "startup");
    await Bun.sleep(400);
    send("Fix a typo\r");
    await waitFor(/Finished on /, "assistant reply");
    await Bun.sleep(1_200);
    await sendWait("/auto explain\r", /Tier \d+ for floor \d+/, "explain");
    await sendWait("/auto feedback solved\r", /Recorded task feedback: solved/, "feedback");
    await sendWait("/auto feedback undo\r", /Auto feedback undone/, "feedback undo");
    await sendWait("/auto learning observe\r", /Auto learning: observe/, "learning");
    await sendWait("/auto learning off\r", /Auto learning: off/, "learning off");
    await sendWait("/omp-auto stats\r", /Auto stats · 30d/, "stats");
    send("\x1b");
    await Bun.sleep(200);
    send("\x03\x03");
    exited = await Promise.race([child.exited, Bun.sleep(10_000).then(() => {
      child.kill();
      return -1;
    })]);
    if (exited === -1) throw new Error(`Inspect TUI timed out at ${columns} columns`);
    if (exited !== 0) throw new Error(`Inspect TUI exited with ${exited}`);
  } finally {
    if (exited === undefined) {
      try { child.kill(); } catch { /* already exited */ }
    }
    try { child.stdin.end(); } catch { /* already closed */ }
    await reader.catch(() => undefined);
  }
}

if (process.stdin.isTTY) {
  const fixture = inspectFixture(process.env.OMP_AUTO_INSPECT_BINARY);
  try { process.exit(await interactive(fixture)); }
  finally { fixture.cleanup(); }
} else {
  for (const columns of [60, 100]) {
    const fixture = inspectFixture(process.env.OMP_AUTO_INSPECT_BINARY);
    try { await scripted(columns, fixture); }
    finally { fixture.cleanup(); }
  }
}
