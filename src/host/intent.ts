import { z } from "zod";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { efforts, taskKinds, type EffortChoice } from "../core/policy";
import { riskLabels } from "../core/risk";
import type { CallNeeds, SelectionState, TaskState, Tier } from "../core/decision";
import { AUTO_MODEL_ID, AUTO_PROVIDER } from "./model";

const entryType = "omp-auto-model:task";
const tier = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
const savedIntent = z.strictObject({
  version: z.literal(1), pin: z.enum([...efforts, "auto"]).optional(),
  levelEntry: z.string().max(128).optional(),
  task: z.strictObject({
    timestamp: z.number().int().nonnegative(), kind: z.enum(taskKinds), complexity: tier, critical: z.boolean(),
    risks: z.array(z.enum(riskLabels)).max(riskLabels.length).optional(),
    expectedOutput: z.number().positive().optional(), preference: z.enum(["speed", "quality"]).optional(),
  }).optional(),
  lastFloor: tier.optional(),
  stage: z.enum(["intake", "explore", "implement", "recover", "environment", "verify", "finish"]).optional(),
});
type Manager = AgentSession["sessionManager"];
export interface BranchIntent {
  session: string;
  anchor: string | null;
  selected?: SelectionState;
  task?: TaskState;
  pin?: EffortChoice | "auto";
  levelEntry?: string;
  lastFloor?: Tier;
  stage?: CallNeeds["stage"];
  restored?: boolean;
  saved?: string;
}

export function restoreIntent(session: string, branch: readonly SessionEntry[]): BranchIntent {
  const intent: BranchIntent = { session, anchor: null };
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type === "reset_boundary" || (entry.type === "model_change" && entry.model !== `${AUTO_PROVIDER}/${AUTO_MODEL_ID}`)) break;
    if (entry.type !== "custom" || entry.customType !== entryType) continue;
    const parsed = savedIntent.safeParse(entry.data);
    if (!parsed.success) break;
    const { task, lastFloor, stage, pin, levelEntry } = parsed.data;
    return { ...intent, pin, levelEntry, task, lastFloor, stage, restored: true, saved: JSON.stringify(parsed.data) };
  }
  return intent;
}

export function persistIntent(manager: Manager, intent: BranchIntent) {
  const { task, lastFloor, stage, pin, levelEntry } = intent;
  const data = { version: 1, pin, levelEntry, task: task && {
    timestamp: task.timestamp, kind: task.kind, complexity: task.complexity, critical: task.critical, risks: task.risks,
    expectedOutput: Number.isFinite(task.expectedOutput) ? task.expectedOutput : undefined, preference: task.preference,
  }, lastFloor, stage };
  const signature = JSON.stringify(data);
  if (intent.saved === signature) return;
  intent.anchor = manager.appendCustomEntry(entryType, data);
  intent.saved = signature;
}
