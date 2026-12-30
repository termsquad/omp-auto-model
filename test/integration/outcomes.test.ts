import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AfterToolCallContext } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { policySchema } from "../../src/core/policy";
import { modelOrigin } from "../../src/host/catalog";
import { OutcomeTracker, type DeliveredCall, type OutcomeHost } from "../../src/host/outcomes";
import type { ObservationRating, ObservationSignal, ObservationSignalKind } from "../../src/runtime/observations";
import { PolicyStore } from "../../src/runtime/policy-store";
import { A, B } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

const usage = { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function assistant(calls: { id: string; name: string; args?: Record<string, unknown> }[] = [],
  stopReason: AssistantMessage["stopReason"] = "toolUse", text = ""): AssistantMessage {
  return {
    role: "assistant", provider: "replay", api: "openai-completions", model: "route-0", timestamp: 1,
    stopReason, usage: { ...usage, output: text ? 1 : 0 },
    content: [
      ...calls.map(call => ({ type: "toolCall" as const, id: call.id, name: call.name, arguments: call.args ?? {} })),
      ...(text ? [{ type: "text" as const, text }] : []),
    ],
  };
}

function result(id: string, name: string, isError: boolean, text: string, details: unknown = {}): ToolResultMessage {
  return { role: "toolResult", toolCallId: id, toolName: name, isError, details, timestamp: 1,
    content: [{ type: "text", text }] };
}

function snapshot(message: AssistantMessage, ids?: readonly string[]): AssistantMessage {
  let call = 0;
  return {
    ...message,
    usage: { ...message.usage, cost: { ...message.usage.cost } },
    content: message.content.map(block => block.type === "toolCall"
      ? { ...block, id: ids?.[call++] ?? block.id }
      : { ...block }),
  };
}

function toolContext(message: AssistantMessage, id: string, name: string, content: ToolResultMessage["content"],
  isError: boolean, details: unknown = {}, args: Record<string, unknown> = {}): AfterToolCallContext {
  return {
    assistantMessage: message, toolCall: { type: "toolCall", id, name, arguments: args }, args,
    result: { content, details }, isError, context: { messages: [], tools: [] },
  } as unknown as AfterToolCallContext;
}

class FakeHost implements OutcomeHost {
  signals: ObservationSignal[] = [];
  rating: ObservationRating = "unknown";
  fail = false;
  activeTask: { taskId: string; generation: number } | undefined = { taskId: "task-1", generation: 1 };
  active() { return this.activeTask; }
  emit(signals: readonly ObservationSignal[]) {
    if (this.fail) return false;
    this.signals.push(...signals);
    return true;
  }
  deleteSignals(entries: readonly { callId: string; kind: ObservationSignalKind }[]) {
    if (this.fail) return false;
    this.signals = this.signals.filter(signal => !entries.some(entry => entry.callId === signal.callId && entry.kind === signal.kind));
    return true;
  }
  deleteTaskSignals(_taskId: string, kinds: readonly ObservationSignalKind[]) {
    if (this.fail) return false;
    this.signals = this.signals.filter(signal => !kinds.includes(signal.kind));
    return true;
  }
  setTaskRating(rating: ObservationRating) {
    if (this.fail) return false;
    this.rating = rating;
    return true;
  }
  commitFeedback(input: {
    deleteSignals?: readonly { callId: string; kind: ObservationSignalKind }[];
    signals?: readonly ObservationSignal[];
    rating?: ObservationRating;
  }) {
    if (this.fail) return false;
    if (input.deleteSignals?.length && !this.deleteSignals(input.deleteSignals)) return false;
    if (input.signals?.length && !this.emit(input.signals)) return false;
    if (input.rating !== undefined && !this.setTaskRating(input.rating)) return false;
    return true;
  }
}

const fakeSession = { sessionId: "session-1" } as unknown as AgentSession;

function deliver(tracker: OutcomeTracker, message: AssistantMessage, callId: string, sequence: number,
  extra: Partial<DeliveredCall> = {}) {
  const sink: ObservationSignal[] = [];
  tracker.deliver({
    session: fakeSession, callId, taskId: "task-1", sequence, generation: 1,
    modelKey: "replay/a", effort: "low", tier: 2, assistant: message, mainAttempts: 1, sink, ...extra,
  });
  return sink;
}

function observe(tracker: OutcomeTracker, message: AssistantMessage, id: string, name: string,
  final: ToolResultMessage, args: Record<string, unknown> = {}) {
  tracker.observeTool(fakeSession,
    toolContext(message, id, name, final.content, final.isError, final.details, args), undefined);
}

function turnEnd(tracker: OutcomeTracker, message: AssistantMessage, results: ToolResultMessage[]) {
  tracker.turnEnd(fakeSession, { message, toolResults: results });
}

function kinds(host: FakeHost) { return host.signals.map(signal => signal.kind); }

test("tool evidence waits for a mutation, attributes repair to its author and never claims solved", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const checkBefore = assistant([{ id: "c0", name: "check" }]);
  deliver(tracker, checkBefore, "call-0", 1);
  observe(tracker, checkBefore, "c0", "check", result("c0", "check", true, "AssertionError: red before edit"));
  turnEnd(tracker, checkBefore, [result("c0", "check", true, "AssertionError: red before edit")]);
  expect(host.signals).toEqual([]);

  const edit = assistant([{ id: "w1", name: "write", args: { path: "a.ts", content: "v1" } }]);
  deliver(tracker, edit, "call-1", 2, { modelKey: "replay/a" });
  observe(tracker, edit, "w1", "write", result("w1", "write", false, "written"));
  turnEnd(tracker, edit, [result("w1", "write", false, "written")]);

  const check = assistant([{ id: "c1", name: "check" }]);
  deliver(tracker, check, "call-2", 3, { modelKey: "replay/b" });
  observe(tracker, check, "c1", "check", result("c1", "check", true, "AssertionError: expected 2 got 1"));
  turnEnd(tracker, check, [result("c1", "check", true, "AssertionError: expected 2 got 1")]);
  expect(host.signals.filter(signal => signal.kind === "check_fail")).toEqual([
    expect.objectContaining({ callId: "call-1", result: "fail" }),
  ]);
  expect(host.signals.filter(signal => signal.kind === "first_check_failed")).toEqual([
    expect.objectContaining({ callId: "call-1" }),
  ]);

  const repair = assistant([{ id: "w2", name: "write", args: { path: "a.ts", content: "v2" } }]);
  deliver(tracker, repair, "call-3", 4, { modelKey: "replay/a" });
  observe(tracker, repair, "w2", "write", result("w2", "write", false, "written"));
  turnEnd(tracker, repair, [result("w2", "write", false, "written")]);

  const green = assistant([{ id: "c2", name: "check" }]);
  deliver(tracker, green, "call-4", 5, { modelKey: "replay/b" });
  observe(tracker, green, "c2", "check", result("c2", "check", false, "All checks passed"));
  turnEnd(tracker, green, [result("c2", "check", false, "All checks passed")]);
  expect(host.signals.filter(signal => signal.kind === "repair")).toEqual([
    expect.objectContaining({ callId: "call-1", author: "call-3", result: "repaired", ordinalStart: 3, ordinalEnd: 5 }),
  ]);
  expect(host.signals.filter(signal => signal.kind === "check_pass")).toEqual([
    expect.objectContaining({ callId: "call-3", result: "pass" }),
  ]);
  tracker.agentEnd(fakeSession);
  expect(host.signals.some(signal => signal.kind === "solved")).toBe(false);
  expect(host.signals.some(signal => signal.kind === "clean")).toBe(false);
});

test("parallel reverse arrivals, missing results and mixed writers abstain without capability labels", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const batch = assistant([{ id: "w1", name: "write" }, { id: "c1", name: "check" }]);
  deliver(tracker, batch, "call-1", 1);
  const write = result("w1", "write", false, "written");
  const check = result("c1", "check", false, "passed");
  observe(tracker, batch, "c1", "check", check);
  observe(tracker, batch, "w1", "write", write);
  turnEnd(tracker, batch, [write, check]);
  expect(kinds(host)).toContain("check_pass");

  host.signals = [];
  const missing = assistant([{ id: "w2", name: "write" }]);
  deliver(tracker, missing, "call-2", 2);
  observe(tracker, missing, "w2", "write", result("w2", "write", false, "written"));
  turnEnd(tracker, missing, []);
  expect(host.signals).toEqual([]);

  const first = assistant([{ id: "w3", name: "write" }]);
  deliver(tracker, first, "call-3", 3, { modelKey: "replay/a" });
  observe(tracker, first, "w3", "write", result("w3", "write", false, "written"));
  turnEnd(tracker, first, [result("w3", "write", false, "written")]);
  const second = assistant([{ id: "w4", name: "write" }]);
  deliver(tracker, second, "call-4", 4, { modelKey: "replay/b" });
  observe(tracker, second, "w4", "write", result("w4", "write", false, "written"));
  turnEnd(tracker, second, [result("w4", "write", false, "written")]);
  const checkMixed = assistant([{ id: "c2", name: "check" }]);
  deliver(tracker, checkMixed, "call-5", 5);
  observe(tracker, checkMixed, "c2", "check", result("c2", "check", false, "passed"));
  turnEnd(tracker, checkMixed, [result("c2", "check", false, "passed")]);
  expect(host.signals).toEqual([]);

  tracker.reset();
  const afterReset = assistant([{ id: "c3", name: "check" }]);
  deliver(tracker, afterReset, "call-6", 6);
  observe(tracker, afterReset, "c3", "check", result("c3", "check", false, "passed"));
  turnEnd(tracker, afterReset, [result("c3", "check", false, "passed")]);
  expect(host.signals).toEqual([]);
});

test("bash checks accept only simple complete test commands and exclude environment or partial output", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const run = (command: string, final: ToolResultMessage) => {
    host.signals = [];
    const message = assistant([{ id: `w-${command}`, name: "write" }, { id: `b-${command}`, name: "bash" }]);
    deliver(tracker, message, `call-${command}`, 1);
    const write = result(`w-${command}`, "write", false, "written");
    const bash = { ...final, toolCallId: `b-${command}`, toolName: "bash" };
    observe(tracker, message, `w-${command}`, "write", write);
    observe(tracker, message, `b-${command}`, "bash", bash, { command });
    turnEnd(tracker, message, [write, bash]);
    return host.signals.map(signal => `${signal.kind}:${signal.result}`);
  };
  expect(run("bun test", result("x", "bash", false, "5 passed", { wallTimeNoticeEmitted: false }))).toContain("check_pass:pass");
  expect(run("tsc --noEmit", result("x", "bash", true, "src/a.ts(1,2): error TS2322: bad", { exitCode: 1 })))
    .toContain("check_fail:fail");
  for (const command of ["echo PASS", "bun test && echo ok", "bun test --skip foo", "bun test --help",
    "bun test --watch", "bun test --passWithNoTests", "python3 -m pytest", "bash -c 'bun test'",
    "pytest --co", "pytest -h", "pytest -V", "go test -list .", "go test -list=.", "tsc --noEmit --showConfig"]) {
    expect(run(command, result("x", "bash", false, "PASS", { wallTimeNoticeEmitted: false }))).toEqual([]);
  }
  expect(run("bun test", result("x", "bash", false, "PASS", { outputIncomplete: true }))).toEqual([]);
  expect(run("bun test", result("x", "bash", false, "0 tests ran", { wallTimeNoticeEmitted: false }))).toEqual([]);
  expect(run("bun test", result("x", "bash", true, "spawn bun ENOENT", { exitCode: 127 }))).toEqual([]);
  expect(run("bun test", result("x", "bash", true, "AssertionError: expected 1", { exitCode: 1 })))
    .toContain("check_fail:fail");
});

test("invocation errors, loops, truncation, retry and preference signals stay distinct", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const invalid = assistant([{ id: "i1", name: "check" }]);
  deliver(tracker, invalid, "call-1", 1);
  observe(tracker, invalid, "i1", "check", result("i1", "check", true, 'Validation failed for tool "check": missing path'));
  turnEnd(tracker, invalid, [result("i1", "check", true, 'Validation failed for tool "check": missing path')]);
  expect(host.signals.map(signal => signal.kind)).toEqual(["invocation_error"]);

  host.signals = [];
  const loop = assistant([{ id: "l1", name: "check" }]);
  deliver(tracker, loop, "call-2", 2);
  observe(tracker, loop, "l1", "check", result("l1", "check", true, "Auto skipped a repeated tool call."));
  turnEnd(tracker, loop, [result("l1", "check", true, "Auto skipped a repeated tool call.")]);
  expect(host.signals.map(signal => signal.kind)).toEqual(["loop"]);

  host.signals = [];
  const sink = deliver(tracker, assistant([], "length", "partial file"), "call-3", 3,
    { mainAttempts: 2, modelKey: "replay/b", effort: "high", tier: 3,
      base: { key: "replay/a", effort: "low", tier: 2 },
      effective: { key: "replay/b", effort: "high", tier: 3 }, preference: "speed" });
  expect(sink.map(signal => signal.kind).sort()).toEqual(["escalation", "fallback", "preference_speed", "retry", "switch", "truncated"]);
  expect(sink.find(signal => signal.kind === "preference_speed")).toMatchObject({ preference: "speed" });
  host.emit(sink);
  const later = deliver(tracker, assistant([], "stop", "ok"), "call-4", 4, { preference: "quality" });
  expect(later.map(signal => signal.kind)).toContain("preference_quality");
  expect(host.signals.some(signal => signal.kind === "preference_speed")).toBe(false);
  expect(host.signals.some(signal => signal.kind === "solved")).toBe(false);
});

test("feedback replaces votes, undo removes only the last rating and keeps objective signals", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const message = assistant([], "stop", "done");
  const objectiveSink = deliver(tracker, message, "call-1", 1, { mainAttempts: 2 });
  host.emit(objectiveSink);
  expect(host.signals.some(signal => signal.kind === "retry")).toBe(true);
  const objective = host.signals.length;
  tracker.agentEnd(fakeSession);
  expect(tracker.feedback("solved")).toBe("Recorded task feedback: solved.");
  expect(host.rating).toBe("solved");
  expect(host.signals.filter(signal => signal.kind === "solved")).toHaveLength(1);
  expect(tracker.feedback("failed")).toBe("Recorded task feedback: failed.");
  expect(host.signals.filter(signal => signal.kind === "solved")).toEqual([]);
  expect(host.signals.filter(signal => signal.kind === "failed")).toHaveLength(1);
  expect(host.rating).toBe("failed");
  expect(tracker.feedback("undo")).toBe("Auto feedback undone.");
  expect(host.signals.filter(signal => signal.kind === "failed")).toEqual([]);
  expect(host.rating).toBe("unknown");
  expect(host.signals.slice(0, objective).map(signal => signal.kind)).toContain("retry");
  expect(host.signals).toHaveLength(objective);
  expect(tracker.feedback("prefer")).toBe("Recorded model preference: prefer.");
  expect(host.signals.filter(signal => signal.kind === "prefer")).toHaveLength(1);
  expect(tracker.feedback("avoid")).toBe("Recorded model preference: avoid.");
  expect(host.signals.filter(signal => signal.kind === "prefer")).toEqual([]);
  expect(host.signals.filter(signal => signal.kind === "avoid")).toHaveLength(1);
  expect(tracker.feedback("undo")).toBe("Auto feedback undone.");
  expect(host.signals.filter(signal => signal.kind === "avoid")).toEqual([]);
});

test("direct checks with contradictory exit codes, unrelated green checks and incomplete batches stay uncredited", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const write = assistant([{ id: "w1", name: "write", args: { path: "a.ts" } }]);
  deliver(tracker, write, "call-1", 1);
  observe(tracker, write, "w1", "write", result("w1", "write", false, "written"));
  turnEnd(tracker, write, [result("w1", "write", false, "written")]);

  const direct = assistant([{ id: "c1", name: "check" }]);
  deliver(tracker, direct, "call-2", 2);
  observe(tracker, direct, "c1", "check", result("c1", "check", false, "passed", { exitCode: 1 }));
  turnEnd(tracker, direct, [result("c1", "check", false, "passed", { exitCode: 1 })]);
  expect(host.signals).toEqual([]);

  const red = assistant([{ id: "b1", name: "bash" }]);
  deliver(tracker, red, "call-3", 3);
  const redResult = result("b1", "bash", true, "AssertionError: expected 1", { exitCode: 1 });
  observe(tracker, red, "b1", "bash", redResult, { command: "bun test" });
  turnEnd(tracker, red, [redResult]);
  const edit = assistant([{ id: "w2", name: "edit", args: { path: "a.ts" } }]);
  deliver(tracker, edit, "call-4", 4);
  observe(tracker, edit, "w2", "edit", result("w2", "edit", false, "edited"));
  turnEnd(tracker, edit, [result("w2", "edit", false, "edited")]);

  const unrelated = assistant([{ id: "b2", name: "bash" }]);
  deliver(tracker, unrelated, "call-5", 5);
  const unrelatedResult = result("b2", "bash", false, "ok", { exitCode: 0 });
  observe(tracker, unrelated, "b2", "bash", unrelatedResult, { command: "tsc --noEmit" });
  turnEnd(tracker, unrelated, [unrelatedResult]);
  expect(host.signals.some(signal => signal.kind === "check_pass")).toBe(false);

  const green = assistant([{ id: "b3", name: "bash" }]);
  deliver(tracker, green, "call-6", 6);
  const greenResult = result("b3", "bash", false, "ok", { exitCode: 0 });
  observe(tracker, green, "b3", "bash", greenResult, { command: "bun test" });
  turnEnd(tracker, green, [greenResult]);
  expect(host.signals.find(signal => signal.kind === "repair")).toMatchObject({
    callId: "call-1", author: "call-4", ordinalStart: 3, ordinalEnd: 6,
  });

  const laterEdit = assistant([{ id: "w3", name: "write", args: { path: "a.ts" } }]);
  deliver(tracker, laterEdit, "call-7", 7);
  observe(tracker, laterEdit, "w3", "write", result("w3", "write", false, "written"));
  turnEnd(tracker, laterEdit, [result("w3", "write", false, "written")]);
  expect(host.signals.some(signal => signal.kind === "repair")).toBe(false);

  const batch = assistant([{ id: "w4", name: "write" }, { id: "r1", name: "read" }]);
  deliver(tracker, batch, "call-8", 8);
  const writeResult = result("w4", "write", false, "written");
  observe(tracker, batch, "w4", "write", writeResult);
  turnEnd(tracker, batch, [writeResult]);
  const after = assistant([{ id: "c2", name: "check" }]);
  deliver(tracker, after, "call-9", 9);
  observe(tracker, after, "c2", "check", result("c2", "check", false, "passed"));
  turnEnd(tracker, after, [result("c2", "check", false, "passed")]);
  expect(host.signals.some(signal => signal.kind === "check_pass" && signal.callId === "call-8")).toBe(false);
});

test("feedback persistence failure leaves votes and objective signals unchanged", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const message = assistant([], "stop", "done");
  const sink = deliver(tracker, message, "call-1", 1, { mainAttempts: 2 });
  host.emit(sink);
  tracker.agentEnd(fakeSession);
  host.fail = true;
  expect(tracker.feedback("solved")).toBe("Could not update local Auto feedback.");
  expect(host.rating).toBe("unknown");
  expect(host.signals.some(signal => signal.kind === "solved")).toBe(false);
  expect(host.signals.some(signal => signal.kind === "retry")).toBe(true);
  host.fail = false;
  expect(tracker.feedback("solved")).toBe("Recorded task feedback: solved.");
});

test("generic check errors, service bash runs and final incomplete results never count as verification", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const generic = assistant([{ id: "g1", name: "check" }]);
  deliver(tracker, generic, "call-1", 1);
  observe(tracker, generic, "g1", "check", result("g1", "check", true, "configuration file missing"));
  turnEnd(tracker, generic, [result("g1", "check", true, "configuration file missing")]);
  expect(host.signals).toEqual([]);

  const service = assistant([{ id: "s1", name: "bash" }]);
  deliver(tracker, service, "call-2", 2);
  observe(tracker, service, "s1", "bash", result("s1", "bash", false, "PASS", { service: { name: "dev" } }),
    { command: "bun test" });
  turnEnd(tracker, service, [result("s1", "bash", false, "PASS", { service: { name: "dev" } })]);
  expect(host.signals).toEqual([]);

  const write = assistant([{ id: "w1", name: "write" }]);
  deliver(tracker, write, "call-3", 3);
  observe(tracker, write, "w1", "write", result("w1", "write", false, "written"));
  turnEnd(tracker, write, [result("w1", "write", false, "written")]);
  const check = assistant([{ id: "c1", name: "check" }]);
  deliver(tracker, check, "call-4", 4);
  observe(tracker, check, "c1", "check", result("c1", "check", false, "PASS"));
  const incomplete = result("c1", "check", false, "PASS", { outputIncomplete: true });
  turnEnd(tracker, check, [incomplete]);
  expect(host.signals.some(signal => signal.kind === "check_pass")).toBe(false);
});

test("validation results without afterToolCall hooks and incomplete mutation batches abstain safely", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const invalid = assistant([{ id: "v1", name: "write" }]);
  deliver(tracker, invalid, "call-1", 1);
  turnEnd(tracker, invalid, [result("v1", "write", true, 'Validation failed for tool "write": missing path')]);
  expect(host.signals.map(signal => signal.kind)).toEqual(["invocation_error"]);

  host.signals = [];
  const write = assistant([{ id: "w1", name: "write" }]);
  deliver(tracker, write, "call-2", 2);
  observe(tracker, write, "w1", "write", result("w1", "write", false, "written"));
  turnEnd(tracker, write, [result("w1", "write", false, "written")]);
  const check = assistant([{ id: "c1", name: "check" }]);
  deliver(tracker, check, "call-3", 3);
  observe(tracker, check, "c1", "check", result("c1", "check", false, "PASS"));
  turnEnd(tracker, check, [result("c1", "check", false, "PASS")]);
  expect(host.signals.some(signal => signal.kind === "check_pass")).toBe(true);
  const later = assistant([{ id: "w2", name: "write" }]);
  deliver(tracker, later, "call-4", 4);
  observe(tracker, later, "w2", "write", result("w2", "write", false, "written"));
  turnEnd(tracker, later, []);
  expect(host.signals.some(signal => signal.kind === "check_pass")).toBe(false);
  tracker.agentEnd(fakeSession);
  expect(host.signals.some(signal => signal.kind === "clean")).toBe(false);
});

test("repairs keep the original failed block, interval and first failure across attempts", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const write = assistant([{ id: "w1", name: "write" }]);
  deliver(tracker, write, "call-1", 2);
  observe(tracker, write, "w1", "write", result("w1", "write", false, "written"));
  turnEnd(tracker, write, [result("w1", "write", false, "written")]);
  const red = assistant([{ id: "c1", name: "check" }]);
  deliver(tracker, red, "call-2", 3);
  observe(tracker, red, "c1", "check", result("c1", "check", true, "AssertionError: expected 2 got 1"));
  turnEnd(tracker, red, [result("c1", "check", true, "AssertionError: expected 2 got 1")]);
  const repair1 = assistant([{ id: "w2", name: "write" }]);
  deliver(tracker, repair1, "call-3", 4);
  observe(tracker, repair1, "w2", "write", result("w2", "write", false, "written"));
  turnEnd(tracker, repair1, [result("w2", "write", false, "written")]);
  const redAgain = assistant([{ id: "c2", name: "check" }]);
  deliver(tracker, redAgain, "call-4", 5);
  observe(tracker, redAgain, "c2", "check", result("c2", "check", true, "AssertionError: expected 2 got 1"));
  turnEnd(tracker, redAgain, [result("c2", "check", true, "AssertionError: expected 2 got 1")]);
  const repair2 = assistant([{ id: "w3", name: "write" }]);
  deliver(tracker, repair2, "call-5", 6);
  observe(tracker, repair2, "w3", "write", result("w3", "write", false, "written"));
  turnEnd(tracker, repair2, [result("w3", "write", false, "written")]);
  const green = assistant([{ id: "c3", name: "check" }]);
  deliver(tracker, green, "call-6", 7);
  observe(tracker, green, "c3", "check", result("c3", "check", false, "PASS"));
  turnEnd(tracker, green, [result("c3", "check", false, "PASS")]);
  expect(host.signals.filter(signal => signal.kind === "first_check_failed")).toHaveLength(1);
  expect(host.signals.filter(signal => signal.kind === "repair")).toEqual([
    expect.objectContaining({ callId: "call-1", author: "call-5", ordinalStart: 3, ordinalEnd: 7 }),
  ]);
});

test("effort-only changes do not emit physical switches and bash check identity includes cwd", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  deliver(tracker, assistant([], "stop", "one"), "call-1", 1, { effort: "low", tier: 2 });
  const sink = deliver(tracker, assistant([], "stop", "two"), "call-2", 2, { effort: "high", tier: 2 });
  expect(sink.map(signal => signal.kind)).toContain("escalation");
  expect(sink.map(signal => signal.kind)).not.toContain("switch");

  host.signals = [];
  const write = assistant([{ id: "w1", name: "write" }]);
  deliver(tracker, write, "call-3", 3);
  observe(tracker, write, "w1", "write", result("w1", "write", false, "written"));
  turnEnd(tracker, write, [result("w1", "write", false, "written")]);
  const red = assistant([{ id: "c1", name: "bash" }]);
  deliver(tracker, red, "call-4", 4);
  const redResult = result("c1", "bash", true, "AssertionError: bad", { exitCode: 1, cwd: "/repo/a" });
  observe(tracker, red, "c1", "bash", redResult, { command: "bun test" });
  turnEnd(tracker, red, [redResult]);
  const repair = assistant([{ id: "w2", name: "write" }]);
  deliver(tracker, repair, "call-5", 5);
  observe(tracker, repair, "w2", "write", result("w2", "write", false, "written"));
  turnEnd(tracker, repair, [result("w2", "write", false, "written")]);
  const green = assistant([{ id: "c2", name: "bash" }]);
  deliver(tracker, green, "call-6", 6);
  const greenResult = result("c2", "bash", false, "5 passed", { exitCode: 0, cwd: "/repo/b" });
  observe(tracker, green, "c2", "bash", greenResult, { command: "bun test" });
  turnEnd(tracker, green, [greenResult]);
  expect(host.signals.some(signal => signal.kind === "repair")).toBe(false);
});

test("undo removes active superseded votes, reopening keeps preferences and persistence failure is reported", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  deliver(tracker, assistant([], "stop", "done"), "call-1", 1);
  tracker.agentEnd(fakeSession);
  expect(tracker.feedback("prefer")).toBe("Recorded model preference: prefer.");
  expect(tracker.feedback("solved")).toBe("Recorded task feedback: solved.");
  expect(tracker.feedback("failed")).toBe("Recorded task feedback: failed.");
  expect(tracker.feedback("undo")).toBe("Auto feedback undone.");
  expect(tracker.feedback("undo")).toBe("Auto feedback undone.");
  expect(host.signals.filter(signal => signal.kind === "prefer")).toEqual([]);
  expect(tracker.feedback("undo")).toBe("Nothing to undo.");

  tracker.reopenTask("task-1");
  deliver(tracker, assistant([], "stop", "next"), "call-2", 2);
  tracker.agentEnd(fakeSession);
  expect(tracker.feedback("avoid")).toBe("Recorded model preference: avoid.");
  host.fail = true;
  expect(tracker.feedback("solved")).toBe("Could not update local Auto feedback.");
  expect(host.signals.filter(signal => signal.kind === "solved")).toEqual([]);
});

test("bash summaries ignore zero counts and reject listing or version flags", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  let index = 0;
  const run = (command: string, final: ToolResultMessage) => {
    host.signals = [];
    index++;
    const message = assistant([{ id: `sw-${index}`, name: "write" }, { id: `sb-${index}`, name: "bash" }]);
    deliver(tracker, message, `call-s-${index}`, index);
    const write = result(`sw-${index}`, "write", false, "written");
    const bash = { ...final, toolCallId: `sb-${index}`, toolName: "bash" };
    observe(tracker, message, `sw-${index}`, "write", write);
    observe(tracker, message, `sb-${index}`, "bash", bash, { command });
    turnEnd(tracker, message, [write, bash]);
    return host.signals.map(signal => `${signal.kind}:${signal.result}`);
  };
  expect(run("bun test", result("x", "bash", false, "5 passed, 0 skipped, 0 failed", { wallTimeNoticeEmitted: false })))
    .toContain("check_pass:pass");
  expect(run("pytest -q tests", result("x", "bash", false, "5 passed, 1 skipped, 0 failed", { wallTimeNoticeEmitted: false })))
    .toEqual([]);
  expect(run("go test ./...", result("x", "bash", false, "ok example 0.1s", { wallTimeNoticeEmitted: false })))
    .toContain("check_pass:pass");
  expect(run("bun test", result("x", "bash", true, "1 failed", { exitCode: 1 }))).toContain("check_fail:fail");
  expect(run("bun test", result("x", "bash", true, "0 failed", { exitCode: 1 }))).toEqual([]);
  expect(run("bun test", result("x", "bash", false, "5 passed, 0 skipped, 1 failed", { wallTimeNoticeEmitted: false })))
    .toContain("check_fail:fail");
  expect(run("go test -list .", result("x", "bash", false, "PASS", { wallTimeNoticeEmitted: false }))).toEqual([]);
  expect(run("pytest -V", result("x", "bash", false, "PASS", { wallTimeNoticeEmitted: false }))).toEqual([]);
});

test("generic and service failures after a mutation abstain and keep the positive path", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const write = assistant([{ id: "w1", name: "write" }]);
  deliver(tracker, write, "call-1", 1);
  observe(tracker, write, "w1", "write", result("w1", "write", false, "written"));
  turnEnd(tracker, write, [result("w1", "write", false, "written")]);

  const generic = assistant([{ id: "g1", name: "check" }]);
  deliver(tracker, generic, "call-2", 2);
  observe(tracker, generic, "g1", "check", result("g1", "check", true, "configuration file missing"));
  turnEnd(tracker, generic, [result("g1", "check", true, "configuration file missing")]);
  expect(host.signals).toEqual([]);

  const service = assistant([{ id: "s1", name: "bash" }]);
  deliver(tracker, service, "call-3", 3);
  const serviceResult = result("s1", "bash", false, "PASS", { service: { name: "dev" } });
  observe(tracker, service, "s1", "bash", serviceResult, { command: "bun test" });
  turnEnd(tracker, service, [serviceResult]);
  expect(host.signals).toEqual([]);

  const positive = assistant([{ id: "c1", name: "check" }]);
  deliver(tracker, positive, "call-4", 4);
  observe(tracker, positive, "c1", "check", result("c1", "check", false, "PASS"));
  turnEnd(tracker, positive, [result("c1", "check", false, "PASS")]);
  expect(host.signals.filter(signal => signal.kind === "check_pass")).toEqual([
    expect.objectContaining({ callId: "call-1", result: "pass" }),
  ]);
  tracker.agentEnd(fakeSession);
  expect(host.signals.filter(signal => signal.kind === "clean")).toEqual([
    expect.objectContaining({ callId: "call-1" }),
  ]);
});

test("unrelated failing verification preserves the correction author until the failed check repeats", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const write = assistant([{ id: "w1", name: "write" }]);
  deliver(tracker, write, "call-1", 1);
  observe(tracker, write, "w1", "write", result("w1", "write", false, "written"));
  turnEnd(tracker, write, [result("w1", "write", false, "written")]);
  const red = assistant([{ id: "b1", name: "bash" }]);
  deliver(tracker, red, "call-2", 2);
  const redResult = result("b1", "bash", true, "AssertionError: expected 2 got 1", { exitCode: 1 });
  observe(tracker, red, "b1", "bash", redResult, { command: "bun test" });
  turnEnd(tracker, red, [redResult]);
  const edit = assistant([{ id: "w2", name: "write" }]);
  deliver(tracker, edit, "call-3", 3);
  observe(tracker, edit, "w2", "write", result("w2", "write", false, "written"));
  turnEnd(tracker, edit, [result("w2", "write", false, "written")]);
  const unrelated = assistant([{ id: "b2", name: "bash" }]);
  deliver(tracker, unrelated, "call-4", 4);
  const unrelatedResult = result("b2", "bash", true, "src/a.ts(1,2): error TS2322: bad", { exitCode: 1 });
  observe(tracker, unrelated, "b2", "bash", unrelatedResult, { command: "tsc --noEmit" });
  turnEnd(tracker, unrelated, [unrelatedResult]);
  const green = assistant([{ id: "b3", name: "bash" }]);
  deliver(tracker, green, "call-5", 5);
  const greenResult = result("b3", "bash", false, "5 passed", { wallTimeNoticeEmitted: false });
  observe(tracker, green, "b3", "bash", greenResult, { command: "bun test" });
  turnEnd(tracker, green, [greenResult]);
  expect(host.signals.filter(signal => signal.kind === "first_check_failed")).toHaveLength(1);
  expect(host.signals.filter(signal => signal.kind === "repair")).toEqual([
    expect.objectContaining({ callId: "call-1", author: "call-3", ordinalStart: 2, ordinalEnd: 5 }),
  ]);
  expect(host.signals.filter(signal => signal.kind === "check_pass")).toEqual([
    expect.objectContaining({ callId: "call-3" }),
  ]);
});

test("snapshot hooks bind to the active delivered turn without stale IDs", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const stale = assistant([{ id: "w1", name: "write" }]);
  deliver(tracker, stale, "call-stale", 1);
  const write = assistant([{ id: "w1", name: "write", args: { path: "a.ts" } }]);
  deliver(tracker, write, "call-1", 2);
  const writeSnapshot = snapshot(write, ["w1_dup1"]);
  observe(tracker, writeSnapshot, "w1_dup1", "write", result("w1_dup1", "write", false, "written"));
  turnEnd(tracker, writeSnapshot, [result("w1_dup1", "write", false, "written")]);
  const check = assistant([{ id: "c1", name: "check" }]);
  deliver(tracker, check, "call-2", 3);
  const checkSnapshot = snapshot(check, ["c1_dup1"]);
  observe(tracker, checkSnapshot, "c1_dup1", "check", result("c1_dup1", "check", false, "PASS"));
  turnEnd(tracker, checkSnapshot, [result("c1_dup1", "check", false, "PASS")]);
  expect(host.signals.filter(signal => signal.kind === "check_pass")).toEqual([
    expect.objectContaining({ callId: "call-1" }),
  ]);
});

test("duplicate tool IDs and ambiguous mutation batches invalidate provisional and pending attribution", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const write = assistant([{ id: "w1", name: "write" }]);
  deliver(tracker, write, "call-1", 1);
  observe(tracker, write, "w1", "write", result("w1", "write", false, "written"));
  turnEnd(tracker, write, [result("w1", "write", false, "written")]);
  const green = assistant([{ id: "c1", name: "check" }]);
  deliver(tracker, green, "call-2", 2);
  observe(tracker, green, "c1", "check", result("c1", "check", false, "PASS"));
  turnEnd(tracker, green, [result("c1", "check", false, "PASS")]);
  expect(host.signals.some(signal => signal.kind === "check_pass")).toBe(true);

  const duplicate = assistant([{ id: "dup", name: "write" }, { id: "dup", name: "write" }]);
  deliver(tracker, duplicate, "call-3", 3);
  turnEnd(tracker, duplicate, [result("dup", "write", false, "a"), result("dup", "write", false, "b")]);
  expect(host.signals.some(signal => signal.kind === "check_pass")).toBe(false);
  tracker.agentEnd(fakeSession);
  expect(host.signals.some(signal => signal.kind === "clean")).toBe(false);

  tracker.reset();
  host.signals = [];
  const pendingWrite = assistant([{ id: "pw", name: "write" }]);
  deliver(tracker, pendingWrite, "call-10", 1);
  observe(tracker, pendingWrite, "pw", "write", result("pw", "write", false, "written"));
  turnEnd(tracker, pendingWrite, [result("pw", "write", false, "written")]);
  const pendingRed = assistant([{ id: "pr", name: "check" }]);
  deliver(tracker, pendingRed, "call-11", 2);
  observe(tracker, pendingRed, "pr", "check", result("pr", "check", true, "AssertionError: expected 2 got 1"));
  turnEnd(tracker, pendingRed, [result("pr", "check", true, "AssertionError: expected 2 got 1")]);
  const pendingEdit = assistant([{ id: "pe", name: "write" }]);
  deliver(tracker, pendingEdit, "call-12", 3);
  observe(tracker, pendingEdit, "pe", "write", result("pe", "write", false, "written"));
  turnEnd(tracker, pendingEdit, [result("pe", "write", false, "written")]);
  const ambiguous = assistant([{ id: "am", name: "write" }]);
  deliver(tracker, ambiguous, "call-13", 4);
  observe(tracker, ambiguous, "am", "write", result("am", "write", false, "written"));
  turnEnd(tracker, ambiguous, []);
  const laterGreen = assistant([{ id: "lg", name: "check" }]);
  deliver(tracker, laterGreen, "call-14", 5);
  observe(tracker, laterGreen, "lg", "check", result("lg", "check", false, "PASS"));
  turnEnd(tracker, laterGreen, [result("lg", "check", false, "PASS")]);
  expect(host.signals.some(signal => signal.kind === "repair")).toBe(false);
  expect(host.signals.some(signal => signal.kind === "check_pass")).toBe(false);
});

test("contradictory hook and final completions abstain", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const write = assistant([{ id: "w1", name: "write" }]);
  deliver(tracker, write, "call-1", 1);
  observe(tracker, write, "w1", "write", result("w1", "write", false, "written"));
  turnEnd(tracker, write, [result("w1", "write", false, "written")]);
  const red = assistant([{ id: "c1", name: "check" }]);
  deliver(tracker, red, "call-2", 2);
  observe(tracker, red, "c1", "check", result("c1", "check", true, "AssertionError: expected 2 got 1"));
  turnEnd(tracker, red, [result("c1", "check", true, "AssertionError: expected 2 got 1")]);
  const edit = assistant([{ id: "w2", name: "write" }]);
  deliver(tracker, edit, "call-3", 3);
  observe(tracker, edit, "w2", "write", result("w2", "write", false, "written"));
  turnEnd(tracker, edit, [result("w2", "write", true, "AssertionError: write failed")]);
  const green = assistant([{ id: "c2", name: "check" }]);
  deliver(tracker, green, "call-4", 4);
  observe(tracker, green, "c2", "check", result("c2", "check", false, "PASS"));
  turnEnd(tracker, green, [result("c2", "check", false, "PASS")]);
  expect(host.signals.some(signal => signal.kind === "repair")).toBe(false);
  expect(host.signals.some(signal => signal.kind === "check_pass")).toBe(false);

  const write2 = assistant([{ id: "w3", name: "write" }]);
  deliver(tracker, write2, "call-5", 5);
  observe(tracker, write2, "w3", "write", result("w3", "write", false, "written"));
  turnEnd(tracker, write2, [result("w3", "write", false, "written")]);
  const contradictory = assistant([{ id: "c3", name: "check" }]);
  deliver(tracker, contradictory, "call-6", 6);
  observe(tracker, contradictory, "c3", "check", result("c3", "check", true, "configuration file missing"));
  turnEnd(tracker, contradictory, [result("c3", "check", true, "AssertionError: expected 2 got 1")]);
  expect(host.signals.some(signal => signal.kind === "check_fail" && signal.callId === "call-5")).toBe(false);
  const positive = assistant([{ id: "c4", name: "check" }]);
  deliver(tracker, positive, "call-7", 7);
  observe(tracker, positive, "c4", "check", result("c4", "check", false, "PASS"));
  turnEnd(tracker, positive, [result("c4", "check", false, "PASS")]);
  expect(host.signals.filter(signal => signal.kind === "check_pass")).toEqual([
    expect.objectContaining({ callId: "call-5" }),
  ]);
});

test("reopen preserves unresolved repair and preference while clearing terminal labels", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const write = assistant([{ id: "w1", name: "write" }]);
  const writeSink = deliver(tracker, write, "call-1", 1, { preference: "speed" });
  host.emit(writeSink);
  observe(tracker, write, "w1", "write", result("w1", "write", false, "written"));
  turnEnd(tracker, write, [result("w1", "write", false, "written")]);
  const red = assistant([{ id: "c1", name: "check" }]);
  deliver(tracker, red, "call-2", 2, { preference: "speed" });
  observe(tracker, red, "c1", "check", result("c1", "check", true, "AssertionError: expected 2 got 1"));
  turnEnd(tracker, red, [result("c1", "check", true, "AssertionError: expected 2 got 1")]);
  const edit = assistant([{ id: "w2", name: "write" }]);
  deliver(tracker, edit, "call-3", 3, { preference: "speed" });
  observe(tracker, edit, "w2", "write", result("w2", "write", false, "written"));
  turnEnd(tracker, edit, [result("w2", "write", false, "written")]);
  tracker.agentEnd(fakeSession);
  expect(tracker.feedback("prefer")).toBe("Recorded model preference: prefer.");
  expect(tracker.feedback("solved")).toBe("Recorded task feedback: solved.");
  expect(host.signals.filter(signal => signal.kind === "solved")).toHaveLength(1);
  expect(host.signals.filter(signal => signal.kind === "solved")[0]!.author).toBeUndefined();
  tracker.reopenTask("task-1");
  expect(host.rating).toBe("unknown");
  expect(host.signals.some(signal => signal.kind === "solved" || signal.kind === "failed" || signal.kind === "clean"))
    .toBe(false);
  expect(host.signals.filter(signal => signal.kind === "preference_speed")).toHaveLength(1);
  expect(host.signals.filter(signal => signal.kind === "prefer")).toHaveLength(1);
  expect(tracker.lastClosed()).toBeUndefined();
  expect(tracker.feedback("solved")).toBe("No current Auto task to rate.");

  const green = assistant([{ id: "c2", name: "check" }]);
  const greenSink = deliver(tracker, green, "call-4", 4, { preference: "speed" });
  expect(greenSink.some(signal => signal.kind === "preference_speed")).toBe(false);
  observe(tracker, green, "c2", "check", result("c2", "check", false, "PASS"));
  turnEnd(tracker, green, [result("c2", "check", false, "PASS")]);
  expect(host.signals.filter(signal => signal.kind === "repair")).toEqual([
    expect.objectContaining({ callId: "call-1", author: "call-3", ordinalStart: 2, ordinalEnd: 4 }),
  ]);
  expect(host.signals.filter(signal => signal.kind === "check_pass")).toEqual([
    expect.objectContaining({ callId: "call-3" }),
  ]);
  tracker.agentEnd(fakeSession);
  expect(tracker.feedback("undo")).toBe("Auto feedback undone.");
  expect(host.signals.some(signal => signal.kind === "prefer")).toBe(false);
  expect(host.signals.filter(signal => signal.kind === "preference_speed")).toHaveLength(1);
});

test("reset and generation changes discard pending and closed state while late results abstain", () => {
  const host = new FakeHost();
  const tracker = new OutcomeTracker(host);
  const write = assistant([{ id: "w1", name: "write" }]);
  deliver(tracker, write, "call-1", 1);
  observe(tracker, write, "w1", "write", result("w1", "write", false, "written"));
  turnEnd(tracker, write, [result("w1", "write", false, "written")]);
  const red = assistant([{ id: "c1", name: "check" }]);
  deliver(tracker, red, "call-2", 2);
  observe(tracker, red, "c1", "check", result("c1", "check", true, "AssertionError: expected 2 got 1"));
  turnEnd(tracker, red, [result("c1", "check", true, "AssertionError: expected 2 got 1")]);
  const edit = assistant([{ id: "w2", name: "write" }]);
  deliver(tracker, edit, "call-3", 3);
  observe(tracker, edit, "w2", "write", result("w2", "write", false, "written"));
  turnEnd(tracker, edit, [result("w2", "write", false, "written")]);
  const lateMessage = assistant([{ id: "c2", name: "check" }]);
  deliver(tracker, lateMessage, "call-4", 4);
  tracker.agentEnd(fakeSession);
  expect(tracker.lastClosed()?.taskId).toBe("task-1");
  turnEnd(tracker, lateMessage, [result("c2", "check", false, "PASS")]);
  expect(host.signals.some(signal => signal.kind === "repair" || signal.kind === "check_pass")).toBe(false);
  const preReset = assistant([{ id: "pr", name: "check" }]);
  deliver(tracker, preReset, "call-5", 5);
  tracker.reset();
  expect(tracker.lastClosed()).toBeUndefined();
  expect(tracker.feedback("solved")).toBe("No current Auto task to rate.");
  observe(tracker, preReset, "pr", "check", result("pr", "check", false, "PASS"));
  turnEnd(tracker, preReset, [result("pr", "check", false, "PASS")]);
  expect(host.signals.some(signal => signal.kind === "repair" || signal.kind === "check_pass")).toBe(false);

  host.activeTask = { taskId: "task-1", generation: 1 };
  const gen1Write = assistant([{ id: "gw1", name: "write" }]);
  deliver(tracker, gen1Write, "call-10", 1);
  observe(tracker, gen1Write, "gw1", "write", result("gw1", "write", false, "written"));
  turnEnd(tracker, gen1Write, [result("gw1", "write", false, "written")]);
  const gen1Red = assistant([{ id: "gr1", name: "check" }]);
  deliver(tracker, gen1Red, "call-11", 2);
  observe(tracker, gen1Red, "gr1", "check", result("gr1", "check", true, "AssertionError: expected 2 got 1"));
  turnEnd(tracker, gen1Red, [result("gr1", "check", true, "AssertionError: expected 2 got 1")]);
  const gen1Edit = assistant([{ id: "ge1", name: "write" }]);
  deliver(tracker, gen1Edit, "call-12", 3);
  observe(tracker, gen1Edit, "ge1", "write", result("ge1", "write", false, "written"));
  turnEnd(tracker, gen1Edit, [result("ge1", "write", false, "written")]);
  tracker.agentEnd(fakeSession);
  host.activeTask = { taskId: "task-1", generation: 2 };
  const before = host.signals.length;
  const lateCheck = assistant([{ id: "lc", name: "check" }]);
  deliver(tracker, lateCheck, "call-13", 4, { generation: 1 });
  observe(tracker, lateCheck, "lc", "check", result("lc", "check", false, "PASS"));
  turnEnd(tracker, lateCheck, [result("lc", "check", false, "PASS")]);
  expect(host.signals.slice(before).some(signal => signal.kind === "repair" || signal.kind === "check_pass"))
    .toBe(false);
  const gen2Check = assistant([{ id: "gc", name: "check" }]);
  deliver(tracker, gen2Check, "call-14", 5, { generation: 2 });
  expect(tracker.lastClosed()).toBeUndefined();
  observe(tracker, gen2Check, "gc", "check", result("gc", "check", false, "PASS"));
  turnEnd(tracker, gen2Check, [result("gc", "check", false, "PASS")]);
  expect(host.signals.slice(before).some(signal => signal.kind === "repair" || signal.kind === "check_pass"))
    .toBe(false);
});

function saveOutcomePolicy(agentDir: string) {
  const store = new PolicyStore(agentDir);
  const provider = (id: string) => ({
    enabled: true, billing: "subscription" as const, coverage: "capped-plan" as const, hardCapConfirmed: true,
    originHash: modelOrigin(`https://${id}.invalid`)!.originHash,
  });
  store.save(store.read(), policySchema.parse({ version: 1, routing: { switchMargin: .01, holdCalls: 0 },
    providers: { [A]: provider(A), [B]: provider(B) },
    models: { [`${A}/shared`]: { enabled: true, tier: 3, speed: .95 }, [`${B}/shared`]: { enabled: true, tier: 4, speed: .1 } },
  }));
}

function setOutcomeSpeeds(agentDir: string, aSpeed: number, bSpeed: number) {
  const store = new PolicyStore(agentDir);
  const before = store.read();
  const policy = structuredClone(before.policy);
  policy.models[`${A}/shared`]!.speed = aSpeed;
  policy.models[`${B}/shared`]!.speed = bSpeed;
  store.save(before, policy);
}

function historyRows<T>(agentDir: string, sql: string): T[] {
  const db = new Database(join(agentDir, "omp-auto-model", "history.sqlite"));
  try { return db.query<T, []>(sql).all(); } finally { db.close(); }
}

test("sdk repair scenario records check signals for the author and no solved label", async () => {
  const agentDir = mkdtempSync(join(process.env.HOME!, "outcomes-repair-"));
  try {
    const result = await sdk("outcome-repair", {
      launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`, prompt: "Implement validation",
      async beforePrompt(session) { saveOutcomePolicy(agentDir); await session.prompt("/auto on"); },
      async afterPrompt(session) { await session.waitForIdle(); },
    });
    expect(result.hostErrors).toEqual([]);
    const sends = result.trace.filter(entry => entry.event === "send");
    expect(sends.map(entry => entry.provider)).toEqual([A, A, A, A, A]);
    const signals = historyRows<{ kind: string; result: string; ordinal_start: number | null; ordinal_end: number | null }>(agentDir,
      "SELECT kind, result, ordinal_start, ordinal_end FROM signals ORDER BY kind");
    for (const kind of ["check_fail", "check_pass", "first_check_failed", "repair"]) {
      expect(signals.filter(signal => signal.kind === kind)).toHaveLength(1);
    }
    expect(signals.find(signal => signal.kind === "repair")).toMatchObject({ result: "repaired",
      ordinal_start: expect.any(Number), ordinal_end: expect.any(Number) });
    expect(signals.some(signal => signal.kind === "solved" || signal.kind === "clean")).toBe(false);
    const task = historyRows<{ status: string; rating: string; observation_complete: number }>(agentDir,
      "SELECT status, rating, observation_complete FROM tasks");
    expect(task).toEqual([{ status: "ended", rating: "unknown", observation_complete: 1 }]);
    const calls = historyRows<{ count: number }>(agentDir, "SELECT COUNT(*) AS count FROM calls");
    expect(calls[0]!.count).toBe(5);
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
}, 20_000);

test("sdk cross-physical write and verify persists the repair author and exact interval", async () => {
  const agentDir = mkdtempSync(join(process.env.HOME!, "outcomes-cross-"));
  try {
    const result = await sdk("outcome-cross", {
      launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`, prompt: "Implement validation",
      async beforePrompt(session) { saveOutcomePolicy(agentDir); await session.prompt("/auto on"); },
      async onSendA(call) {
        if (call === 1 || call === 3) setOutcomeSpeeds(agentDir, .1, .95);
        else setOutcomeSpeeds(agentDir, .95, .1);
      },
      async afterPrompt(session) { await session.waitForIdle(); },
    });
    expect(result.hostErrors).toEqual([]);
    const sends = result.trace.filter(entry => entry.event === "send");
    expect(sends.map(entry => entry.provider)).toEqual([A, B, A, B, A]);
    const calls = historyRows<{ call_id: string; sequence: number }>(agentDir,
      "SELECT call_id, sequence FROM calls ORDER BY sequence");
    expect(calls).toHaveLength(5);
    const attempts = historyRows<{ call_id: string; provider_id: string }>(agentDir,
      "SELECT call_id, provider_id FROM attempts WHERE purpose = 'main' ORDER BY call_id, ordinal");
    const providers = new Map(attempts.map(attempt => [attempt.call_id, attempt.provider_id]));
    const signals = historyRows<{ call_id: string; kind: string; result: string; author: string | null;
      ordinal_start: number | null; ordinal_end: number | null }>(agentDir,
      "SELECT call_id, kind, result, author, ordinal_start, ordinal_end FROM signals ORDER BY kind");
    for (const kind of ["check_fail", "check_pass", "first_check_failed", "repair"]) {
      expect(signals.filter(signal => signal.kind === kind)).toHaveLength(1);
    }
    const repair = signals.find(signal => signal.kind === "repair")!;
    expect(repair).toMatchObject({
      call_id: calls[0]!.call_id, author: calls[2]!.call_id, result: "repaired",
      ordinal_start: calls[1]!.sequence, ordinal_end: calls[3]!.sequence,
    });
    expect(providers.get(repair.author!)).toBe(providers.get(calls[0]!.call_id));
    expect(providers.get(repair.author!)).not.toBe(providers.get(calls[1]!.call_id));
    expect(providers.get(calls[1]!.call_id)).toBe(providers.get(calls[3]!.call_id));
    expect(signals.find(signal => signal.kind === "check_pass")).toMatchObject({ call_id: calls[2]!.call_id });
    expect(signals.some(signal => signal.kind === "solved" || signal.kind === "clean")).toBe(false);
    const task = historyRows<{ status: string; rating: string }>(agentDir, "SELECT status, rating FROM tasks");
    expect(task).toEqual([{ status: "ended", rating: "unknown" }]);
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
}, 20_000);

test("sdk clean verification and provider truncation never fabricate solved", async () => {
  const agentDir = mkdtempSync(join(process.env.HOME!, "outcomes-clean-"));
  try {
    await sdk("outcome-clean", {
      launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`, prompt: "Implement validation",
      async beforePrompt(session) { saveOutcomePolicy(agentDir); await session.prompt("/auto on"); },
      async afterPrompt(session) { await session.waitForIdle(); },
    });
    const cleanSignals = historyRows<{ kind: string }>(agentDir, "SELECT kind FROM signals ORDER BY kind");
    expect(cleanSignals.map(signal => signal.kind)).toEqual(["check_pass", "clean"]);
    expect(cleanSignals.some(signal => signal.kind === "solved")).toBe(false);

    const truncatedDir = mkdtempSync(join(process.env.HOME!, "outcomes-trunc-"));
    try {
      await sdk("truncated", {
        launcher: true, productRouter: true, persist: true, agentDir: truncatedDir, model: `${A}/shared`, prompt: "Fix a typo",
        async beforePrompt(session) { saveOutcomePolicy(truncatedDir); await session.prompt("/auto on"); },
        async afterPrompt(session) { await session.waitForIdle(); },
      });
      const truncated = historyRows<{ kind: string }>(truncatedDir, "SELECT kind FROM signals ORDER BY kind");
      expect(truncated.map(signal => signal.kind)).toContain("truncated");
      expect(truncated.some(signal => signal.kind === "solved")).toBe(false);
    } finally { rmSync(truncatedDir, { recursive: true, force: true }); }
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
}, 20_000);

test("sdk feedback and automatic preferences persist replaceable votes without duplicating the denominator", async () => {
  const agentDir = mkdtempSync(join(process.env.HOME!, "outcomes-feedback-"));
  try {
    const signals = () => historyRows<{ kind: string; author: string | null; rating: string | null;
      preference: string | null }>(agentDir,
      "SELECT kind, author, rating, preference FROM signals ORDER BY kind");
    const task = () => historyRows<{ rating: string; preference: string | null }>(agentDir,
      "SELECT rating, preference FROM tasks");
    const result = await sdk("plain", {
      launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`,
      prompt: "Fix a typo. Prioritize speed.",
      async beforePrompt(session) { saveOutcomePolicy(agentDir); await session.prompt("/auto on"); },
      async afterPrompt(session) {
        expect(signals().map(signal => signal.kind)).toEqual(["preference_speed"]);
        expect(task()).toEqual([{ rating: "unknown", preference: "speed" }]);
        await session.prompt("/auto feedback solved");
        expect(signals()).toEqual([
          expect.objectContaining({ kind: "preference_speed" }),
          expect.objectContaining({ kind: "solved", author: null, rating: "solved" }),
        ]);
        expect(task()).toEqual([{ rating: "solved", preference: "speed" }]);
        await session.prompt("/auto feedback failed");
        expect(signals()).toEqual([
          expect.objectContaining({ kind: "failed", author: null, rating: "failed" }),
          expect.objectContaining({ kind: "preference_speed" }),
        ]);
        expect(task()).toEqual([{ rating: "failed", preference: "speed" }]);
        await session.prompt("/auto feedback undo");
        expect(signals().map(signal => signal.kind)).toEqual(["preference_speed"]);
        expect(task()).toEqual([{ rating: "unknown", preference: "speed" }]);
        await session.prompt("/auto feedback prefer");
        expect(signals()).toEqual([
          expect.objectContaining({ kind: "prefer", rating: null }),
          expect.objectContaining({ kind: "preference_speed" }),
        ]);
        expect(signals().find(signal => signal.kind === "prefer")!.author).not.toBeNull();
        await session.prompt("/auto feedback avoid");
        expect(signals()).toEqual([
          expect.objectContaining({ kind: "avoid", rating: null }),
          expect.objectContaining({ kind: "preference_speed" }),
        ]);
        expect(signals().find(signal => signal.kind === "avoid")!.author).not.toBeNull();
        await session.prompt("/auto feedback undo");
        expect(signals().map(signal => signal.kind)).toEqual(["preference_speed"]);
        expect(task()).toEqual([{ rating: "unknown", preference: "speed" }]);
        await session.prompt("/auto status");
      },
    });
    expect(result.hostErrors).toEqual([]);
    expect(result.trace.filter(entry => entry.event === "send")).toHaveLength(1);
    const notifications = result.notifications.join("\n");
    expect(notifications).toContain("Recorded task feedback: solved.");
    expect(notifications).toContain("Recorded task feedback: failed.");
    expect(notifications).toContain("Auto feedback undone.");
    expect(notifications).toContain("Recorded model preference: prefer.");
    expect(notifications).toContain("Recorded model preference: avoid.");
    expect(signals()).toEqual([expect.objectContaining({ kind: "preference_speed", preference: "speed" })]);
    expect(task()).toEqual([{ rating: "unknown", preference: "speed" }]);
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
}, 20_000);

test("sdk fallback records retry, fallback, escalation and switch separately", async () => {
  const agentDir = mkdtempSync(join(process.env.HOME!, "outcomes-fallback-"));
  try {
    await sdk("quota", {
      launcher: true, productRouter: true, persist: true, agentDir, model: `${A}/shared`, prompt: "Fix a typo",
      async beforePrompt(session) { saveOutcomePolicy(agentDir); await session.prompt("/auto on"); },
    });
    const signals = historyRows<{ kind: string; call_id: string }>(agentDir,
      "SELECT kind, call_id FROM signals ORDER BY kind");
    const names = signals.map(signal => signal.kind);
    for (const kind of ["retry", "fallback", "escalation", "switch"]) expect(names).toContain(kind);
    expect(names).not.toContain("solved");
  } finally { rmSync(agentDir, { recursive: true, force: true }); }
}, 20_000);
