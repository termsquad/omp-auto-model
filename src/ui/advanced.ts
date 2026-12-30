import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import type { Policy } from "../core/policy";

export function settingsSummary({ routing, classifier, providers }: Policy) {
  const lines = [
    `Context window cap: ${routing.contextWindowCap ?? "Pool maximum"}`,
    `Output token cap: ${routing.outputTokenCap ?? "Pool maximum"}`,
    `Reclassification cooldown: ${classifier.reclassifyCooldownMs / 1000} s`,
    `Judge calls per hour: ${classifier.maxCallsPerHour}`,
  ];
  for (const [id, provider] of Object.entries(providers)) lines.push(`${id}: ${provider.reservePct}% ${provider.reserveMode} reserve`);
  return lines;
}

export async function editAdvanced(ctx: ExtensionCommandContext, policy: Policy, path: string) {
  const { routing, classifier } = policy;
  const ids = Object.keys(policy.providers);
  for (;;) {
    const options = settingsSummary(policy);
    const choice = await ctx.ui.select(`Advanced · ${path}`, [...options, "Save changes", "Cancel"]);
    if (!choice || choice === "Cancel") return false;
    if (choice === "Save changes") return true;
    const index = options.indexOf(choice);
    if (index >= 4) {
      const grant = policy.providers[ids[index - 4]!]!;
      const mode = await ctx.ui.select("Quota reserve", ["Soft: prefer other routes below the reserve", "Strict: require verified quota above the reserve", "Back"]);
      if (!mode || mode === "Back") continue;
      const raw = await ctx.ui.input("Reserve percentage, 0 to 99", String(grant.reservePct));
      if (raw === undefined) continue;
      if (!/^\d+(?:\.\d+)?$/.test(raw) || Number(raw) > 99) { ctx.ui.notify("Enter a percentage from 0 to 99.", "warning"); continue; }
      grant.reserveMode = mode.startsWith("Strict") ? "strict" : "soft";
      grant.reservePct = Number(raw);
      continue;
    }
    const current = [routing.contextWindowCap, routing.outputTokenCap, classifier.reclassifyCooldownMs / 1000, classifier.maxCallsPerHour][index];
    const label = index < 2 ? `${index ? "Output token" : "Context window"} cap (leave blank for the pool maximum)` :
      index === 2 ? "Reclassification cooldown in seconds (1 to 3600)" : "Judge calls per hour (0 to 3600; 0 turns off requests)";
    const raw = await ctx.ui.input(label, current?.toString() ?? "");
    if (raw === undefined) continue;
    const value = Number(raw);
    if (index < 2 && !raw.trim()) {
      if (index === 0) delete routing.contextWindowCap;
      else delete routing.outputTokenCap;
      continue;
    }
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < (index === 3 ? 0 : 1) || (index >= 2 && value > 3600)) {
      ctx.ui.notify(index < 2 ? "Enter a positive whole number or leave the field blank." : "Enter a whole number in the specified range.", "warning");
      continue;
    }
    if (index === 0) routing.contextWindowCap = value;
    else if (index === 1) routing.outputTokenCap = value;
    else if (index === 2) classifier.reclassifyCooldownMs = value * 1000;
    else classifier.maxCallsPerHour = value;
  }
}
