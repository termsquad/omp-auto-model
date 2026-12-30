import type { AgentContext } from "@oh-my-pi/pi-agent-core";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { deriveCall, selectRoutes, type SelectionState, type TaskState } from "../core/decision";
import { quotaFor } from "../core/quota";
import { PolicyStore } from "../runtime/policy-store";
import { allowedModels, permittedCandidates } from "./catalog";
import { AUTO_PROVIDER, isAuto } from "./model";

export class ShadowObserver {
  enabled = false;
  #sessionId: string | undefined;
  #last: string | undefined;
  #previous: SelectionState | undefined;
  #task: TaskState | undefined;
  #store: PolicyStore;
  #tokenizers = new WeakMap<Model, Tokenizer>();

  constructor(agentDir: string) { this.#store = new PolicyStore(agentDir); }

  async observe(session: AgentSession, source: AgentContext, signal?: AbortSignal): Promise<void> {
    if (!this.enabled || isAuto(session.model) || signal?.aborted) return;
    if (this.#sessionId !== session.sessionId) {
      this.#sessionId = session.sessionId;
      this.#last = this.#task = this.#previous = undefined;
    }
    let label: string;
    try {
      const { policy } = this.#store.read();
      const scoped = await allowedModels(session.modelRegistry, session.settings);
      if (!this.enabled || isAuto(session.model) || signal?.aborted) return;
      const candidates = permittedCandidates(scoped.map(model => session.modelRegistry.fitContextWindow(model, session.settings)), policy);
      const context: Context = {
        systemPrompt: source.systemPrompt, tools: source.tools,
        messages: source.messages.filter(message => message.role === "assistant" || message.role === "user" || message.role === "toolResult"),
      };
      const need = deriveCall(context, this.#task);
      if (this.#task?.timestamp !== need.task.timestamp) this.#previous = undefined;
      this.#task = need.task;
      const selected = selectRoutes({ policy, context, need, candidates, previous: this.#previous,
        quota: candidate => quotaFor([], { provider: candidate.model.provider, modelId: candidate.model.id },
          Date.now(), policy.providers[candidate.model.provider]!),
        tokenizer: model => {
          let tokenizer = this.#tokenizers.get(model);
          if (!tokenizer) { tokenizer = new Tokenizer(model); this.#tokenizers.set(model, tokenizer); }
          return tokenizer;
        },
      })[0];
      if (selected) {
        this.#previous = { key: selected.key, held: this.#previous?.key === selected.key ? this.#previous.held + 1 : 0 };
        label = `Shadow · Would use ${selected.key} (${selected.effort}) · ${selected.quota.mode} quota`;
      } else {
        this.#previous = undefined;
        label = "Shadow · No eligible model. Review the model pool and its reserves.";
      }
    } catch { label = "Shadow · Unable to read the current model pool."; }
    if (this.#last !== label) session.emitNotice("info", label, AUTO_PROVIDER);
    this.#last = label;
  }
}
