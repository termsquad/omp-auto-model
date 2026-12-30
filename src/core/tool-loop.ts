import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";

interface Invocation { id: string; name: string; arguments: unknown }
const guarded = /^(?:check|test|verify|write|edit|patch|apply_patch)$/;

function same(a: Invocation, b: Invocation): boolean {
  return a.name === b.name && isDeepStrictEqual(a.arguments, b.arguments);
}

// Only an uninterrupted suffix counts. A user message, a different operation,
// or a batch doing other work may have changed what the same arguments mean.
export function repeatedTool(messages: readonly AgentMessage[], pending?: Invocation) {
  if (pending && !guarded.test(pending.name)) return 0;
  let previousFailure: unknown;
  let index = messages.length - 1;
  const tail = messages[index];
  if (pending && tail?.role === "assistant" && tail.content.some(b => b.type === "toolCall" && b.id === pending.id)) index--;
  let reference = pending;
  let count = pending ? 1 : 0;
  while (count < 3 && index > 0) {
    const result = messages[index--];
    const request = messages[index--];
    if (result?.role !== "toolResult" || request?.role !== "assistant") break;
    if (!guarded.test(result.toolName)) {
      // Polling and reads can legitimately repeat. Only a stable series of
      // identical errors is evidence of a loop, not a single transient error.
      if (!result.isError || (count && !isDeepStrictEqual(result.content, previousFailure))) break;
      previousFailure = result.content;
    }
    const call = request.content.find(block => block.type === "toolCall");
    if (call?.type !== "toolCall" || call.id !== result.toolCallId || call.name !== result.toolName ||
        request.content.some(block => block.type === "toolCall" && block !== call)) break;
    if (reference && !same(reference, call)) break;
    reference = call;
    count++;
  }
  return count;
}

export function duplicateInBatch(content: AssistantMessage["content"], pending: Invocation): boolean {
  if (!guarded.test(pending.name)) return false;
  for (const call of content) {
    if (call.type !== "toolCall") continue;
    if (call.id === pending.id) break;
    if (same(call, pending)) return true;
  }
  return false;
}
