import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// Contract probe only. No settings access, native command replacement or session abort.
export function interceptPrewalk(pi: ExtensionAPI, dir: string) {
  pi.on("input", (event, ctx) => {
    if (ctx.agent.kind !== "main" || ctx.model?.provider !== "omp-auto-model" || ctx.model.id !== "auto") return;
    const [name, verb] = event.text.trim().toLowerCase().split(/\s+/, 2);
    if (name !== "/prewalk" || verb === "off") return;
    appendFileSync(join(dir, "trace.jsonl"), `${JSON.stringify({ event: "intercepted", source: event.source })}\n`);
    ctx.ui.notify("Auto is active. Turn it off before using Prewalk.", "warning");
    return { handled: true };
  });
}

export default function activate(pi: ExtensionAPI) {
  const dir = process.env.OMP_CONTRACT_DIR;
  if (!dir) throw new Error("OMP_CONTRACT_DIR is required");
  interceptPrewalk(pi, dir);
}
