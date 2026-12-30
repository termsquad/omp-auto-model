import { inspectFixture } from "../test/fixtures/cli-contract";

const fixture = inspectFixture(process.env.OMP_AUTO_INSPECT_BINARY);
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const ansi = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

async function interactive() {
  const child = Bun.spawn(fixture.command, { cwd: fixture.dir, env: fixture.env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  return await child.exited;
}

async function scripted(columns: number) {
  const shell = `stty cols ${columns} rows 40 2>/dev/null || true; exec ${fixture.command.map(quote).join(" ")}`;
  const child = Bun.spawn(["script", "-qfec", shell, "/dev/null"], {
    cwd: fixture.dir, env: fixture.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const decoder = new TextDecoder();
  let output = "";
  const reader = (async () => {
    for await (const chunk of child.stdout) output += decoder.decode(chunk, { stream: true });
  })();
  const keys: [number, string][] = [
    [1_800, "Fix a typo\r"],
    [2_500, "/auto explain\r"],
    [900, "/omp-auto stats\r"],
    [900, "\x1b"],
    [500, "/auto learning observe\r"],
    [500, "/auto feedback solved\r"],
    [500, "/auto feedback undo\r"],
    [500, "/auto learning clear\r"],
    [500, "\x1b"],
    [500, "\x03\x03"],
  ];
  for (const [delay, text] of keys) {
    await Bun.sleep(delay);
    try { child.stdin.write(text); child.stdin.flush(); } catch { break; }
  }
  const exited = await Promise.race([child.exited, Bun.sleep(15_000).then(() => {
    child.kill();
    return -1;
  })]);
  try { child.stdin.end(); } catch { /* already closed */ }
  await reader.catch(() => undefined);
  if (exited !== 0 && exited !== -1) throw new Error(`Inspect TUI exited with ${exited}`);
  const plain = output.replace(ansi, "").replace(/\r/g, "");
  if (!/Auto|omp-auto/i.test(plain)) throw new Error(`Inspect TUI produced no Auto surface at ${columns} columns`);
}

if (process.stdin.isTTY) {
  const code = await interactive();
  fixture.cleanup();
  process.exit(code);
} else {
  try {
    for (const columns of [60, 100]) await scripted(columns);
  } finally { fixture.cleanup(); }
}
