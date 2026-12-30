import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Context, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { UsageReport } from "@oh-my-pi/pi-ai/usage";
import { deriveCall, selectRoutes } from "../../src/core/decision";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import { policySchema } from "../../src/core/policy";
import { normalizeQuota, quotaFor } from "../../src/core/quota";
import { chatCandidate, modelOrigin } from "../../src/host/catalog";
import { UsageLedger } from "../../src/runtime/ledger";
import { PolicyStore } from "../../src/runtime/policy-store";
import { A, B } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

function result(name: string, id: number, failed = false): ToolResultMessage {
  return { role: "toolResult", toolCallId: `fixture-${id}`, toolName: name, content: [{ type: "text", text: "synthetic" }], isError: failed, timestamp: id };
}

test("per-call complexity can fall and then recover without losing the task on a continuation", () => {
  const context: Context = { messages: [{ role: "user", content: "Design the architecture for a migration", timestamp: 1 }] };
  const intake = deriveCall(context);
  expect(intake.floor).toBe(3);
  context.messages.push(result("write", 2), result("edit", 3));
  expect(deriveCall(context, intake.task)).toMatchObject({ stage: "implement", floor: 2, task: { complexity: 3 } });
  context.messages.push(result("check", 4, true), result("check", 5, true), { role: "user", content: "Sí, continúa", timestamp: 6 });
  expect(deriveCall(context, intake.task)).toMatchObject({ stage: "recover", floor: 4, task: intake.task });
  const sensitive: Context = { messages: [{ role: "user", content: "Review credential rotation security", timestamp: 1 }, result("write", 2), result("test", 3), result("test", 4)] };
  expect(deriveCall(sensitive)).toMatchObject({ floor: 4, task: { critical: true } });
});

test("a short change of target keeps intent but starts with clean progress; new instructions take precedence", () => {
  const context: Context = { messages: [
    { role: "user", timestamp: 1, content: "Write tests for per-user state isolation." },
    result("check", 2, true), result("test", 3, true),
  ] };
  const failed = deriveCall(context);
  expect(failed.stage).toBe("recover");
  context.messages.push({ role: "user", content: "Haz lo mismo para los demás endpoints.", timestamp: 4 });
  const next = deriveCall(context, failed.task);
  expect(next).toMatchObject({ stage: "intake", kind: "test", floor: 2, inherited: true, retargeted: true, task: { timestamp: 1, risks: ["state isolation"] } });
  expect(next.failure).toBeUndefined();
  context.messages.push(result("check", 5, true), { role: "user", content: "Continue", timestamp: 6 });
  expect(deriveCall(context)).toMatchObject({ stage: "recover", failure: "verification" });
  expect(deriveCall(context).retargeted).toBeUndefined();
  context.messages.push({ role: "user", content: "Now do the same for invoices.", timestamp: 7 });
  expect(deriveCall(context)).toMatchObject({ stage: "intake", kind: "test", retargeted: true, task: { timestamp: 1 } });
  context.messages.push({ role: "user", content: "Do the same for alerts, but only fix a typo.", timestamp: 8 });
  expect(deriveCall(context)).toMatchObject({ floor: 1, kind: "edit", inherited: false, task: { timestamp: 8 } });
  context.messages.push({ role: "user", content: "Aplica lo mismo a las credenciales.", timestamp: 9 });
  expect(deriveCall(context)).toMatchObject({ floor: 4, kind: "security", inherited: false });
  context.messages.push({ role: "user", content: "Same for billing.", timestamp: 10 });
  expect(deriveCall(context)).toMatchObject({ floor: 4, kind: "security", inherited: true });
  context.messages.push({ role: "user", content: "Do the same for legacy.ts.", timestamp: 11 });
  expect(deriveCall(context)).toMatchObject({ floor: 4, inherited: true });
  context.messages.push({ role: "user", content: "Do the same for legacy.ts. Change only the label.", timestamp: 12 });
  expect(deriveCall(context)).toMatchObject({ floor: 1, kind: "edit", inherited: false });
});

test("native prompts determine intent, not the SDK's projected working directory", () => {
  const originals: Context["messages"] = [
    { role: "user", timestamp: 1, content: "Fix a typo" },
    result("check", 2, true),
    { role: "user", timestamp: 3, content: "Continúa" },
  ];
  const context: Context = { messages: originals.map(message => message.role !== "user" ? message : {
    ...message, content: [{ type: "text", text: `<system-reminder>cwd: /design/security</system-reminder>\n${message.content}` }],
  }) };
  expect(deriveCall(context, undefined, originals)).toMatchObject({
    stage: "recover", floor: 2, task: { timestamp: 1, kind: "edit", critical: false },
  });
  const image: Context = { messages: [{ role: "user", timestamp: 1, content: [{ type: "image", data: "AA==", mimeType: "image/png" }] }] };
  expect(deriveCall(image, undefined, originals)).toMatchObject({ vision: true, floor: 2, kind: "vision" });
  expect(deriveCall(image, undefined, [{ role: "user", content: "Review security", timestamp: 1 }])).toMatchObject({
    vision: true, floor: 4, task: { critical: true },
  });
});

test("API error contracts are implementation work; real failures and test-only tasks stay distinct", () => {
  const classify = (content: string) => deriveCall({ messages: [{ role: "user", timestamp: 1, content }] });
  for (const prompt of [
    'Implementa un parser que lance Error("BAD_ROW") para entradas inválidas.',
    "Implement book and throw Error with message DUPLICATE for a repeated ID.",
    "Build an API returning { error: message } for invalid JSON.",
    "API contract: return {error:message} on invalid input.",
    "Replace the handler, returning {error:message} for malformed input.",
    "Implement validation and verify the empty input.",
  ]) expect(classify(prompt)).toMatchObject({ kind: "code", floor: 2 });
  expect(classify("Verifica el inventario con node:assert/strict.")).toMatchObject({ kind: "test", floor: 2 });
  expect(classify("Write unit tests for adjacency.")).toMatchObject({ kind: "test", floor: 2 });
  expect(classify("Verify the label and add tests for the formatting.")).toMatchObject({ kind: "test", floor: 2 });
  expect(classify("Escribe pruebas para el error de formato de la API.")).toMatchObject({ kind: "test", floor: 2 });
  expect(classify("Refactoriza stock, conserva la interfaz.")).toMatchObject({ kind: "code", floor: 2 });
  expect(classify("Refactor the endpoint and keep the API unchanged.")).toMatchObject({ kind: "code", floor: 2 });
  expect(classify("Refactoriza el sistema de almacenamiento.")).toMatchObject({ kind: "architecture", floor: 3 });
  expect(classify("Design a new API contract.")).toMatchObject({ kind: "architecture", floor: 3 });
  expect(classify('Fix Error("BAD_ROW") in production.')).toMatchObject({ kind: "debug", floor: 3 });
  expect(classify('Implement a fix for the error triggered by Error("BAD_ROW").')).toMatchObject({ kind: "debug", floor: 3 });
  expect(classify("Debug a regression in the {error:message} response.")).toMatchObject({ kind: "debug", floor: 3 });
  expect(classify("Investigate a connection failure during a transfer.")).toMatchObject({ kind: "debug", floor: 3 });
  expect(classify("Build failure in the booking module.")).toMatchObject({ kind: "debug", floor: 3 });
  expect(classify("Implement a fix for an intermittent failure during booking.")).toMatchObject({ kind: "debug", floor: 3 });
  expect(classify("Implement concurrent bookings. Failure or rejection is retriable.")).toMatchObject({
    kind: "code", floor: 2, task: { risks: ["concurrent writes"] },
  });
  expect(classify("Verifica una transferencia atómica: si falla el abono, revierte ambas escrituras.")).toMatchObject({
    kind: "test", floor: 2, task: { risks: ["atomic changes"] },
  });
  expect(classify("Implement a batch update with rollback on failure.")).toMatchObject({
    kind: "code", floor: 2, task: { risks: ["atomic changes"] },
  });
});

test("risk signals distinguish cross-call invariants from routine reads and transformations", () => {
  const classify = (content: string) => deriveCall({ messages: [{ role: "user", timestamp: 1, content }] });
  for (const [content, risk] of [
    ["Implementa una copia defensiva. Las mutaciones de resultados anteriores no afectan llamadas posteriores.", "shared references"],
    ["Implement a deep clone of nested records.", "shared references"],
    ["Implement merging overlapping ranges without mutating the input.", "shared references"],
    ["Implementa la unión de intervalos uniendo los pares solapados. No modifiques la entrada.", "shared references"],
    ["Implement a function to consolidate nested objects from frozen inputs.", "shared references"],
    ["Verifica el aislamiento de estado entre sesiones.", "state isolation"],
    ["Build a cache that never leaks data between users.", "state isolation"],
    ["Verify that no state is shared between users.", "state isolation"],
    ["Implement a dashboard that accepts concurrent bookings.", "concurrent writes"],
    ["Rename the button and prevent duplicate deliveries.", "duplicate effects"],
    ["Implementa una transferencia atómica de una cuenta a otra.", "atomic changes"],
    ["Implementa el envío idempotente de pedidos tras reintentos.", "duplicate effects"],
    ["Write tests to prevent charging twice when a request times out.", "duplicate effects"],
    ["Write tests to prevent duplicate payments.", "duplicate effects"],
    ["Implementa reembolsos sin pagos duplicados.", "duplicate effects"],
    ["Evita cobros duplicados.", "duplicate effects"],
    ["Aísla el estado entre sesiones.", "state isolation"],
    ["Ensure at most once delivery.", "duplicate effects"],
    ["Implement a dashboard that must discard stale responses after a newer request.", "response ordering"],
    ["Write tests for an old response arriving after a newer request committed its results.", "response ordering"],
    ["Implementa la búsqueda: ignora respuestas anteriores que llegan después de la más reciente.", "response ordering"],
    ["Verifica que cancelar un suscriptor no aborte la consulta compartida.", "shared cancellation"],
    ["Implement compare-and-swap to avoid lost updates.", "concurrent writes"],
  ] as const) expect(classify(content)).toMatchObject({ stage: "intake", floor: 2, task: { risks: [risk] } });
  for (const content of [
    "Implement sorting without mutating the input.",
    "Implement a list of pairs sorted by key without modifying the input.",
    "Implement merging sorted numbers without changing the input.",
    "Write tests for duplicate rows.",
    "Write tests for a report of duplicate payments.",
    "Implement a list of duplicate payment identifiers.",
    "Implementa una lista de usuarios por sesión.",
    "Implement retries on read-only requests.",
    "Verify the snapshot title and date.",
    "Fix a typo in the shared references heading.",
    "Implement a formatter for duplicate email deliveries and retry counts from the audit log.",
    "Implementa un informe de reservas simultáneas del mes.",
    "Build a read-only table of retry totals. Count each duplicate delivery once per id. Ignore other events.",
    "Implementa una función que cuenta los mensajes enviados dos veces.",
    "Write tests comparing old and newer response schemas.",
    "Write tests for sorting stale responses by timestamp in an array.",
    "Write tests for a parser of atomic transaction identifiers.",
  ]) expect(classify(content).task.risks).toBeUndefined();
  expect(classify("Review credential security and state isolation between sessions")).toMatchObject({ floor: 4, kind: "security" });
});

test("a report or rename cannot mask a separate requirement; a continuation preserves only the active task", () => {
  const context: Context = { messages: [] };
  const turn = (content: string) => {
    context.messages.push({ role: "user", timestamp: context.messages.length + 1, content });
    return deriveCall(context);
  };
  const first = turn("Rename the header and implement a report of concurrent writes. Ensure atomic transfers and prevent duplicate charges.");
  expect(first).toMatchObject({ kind: "code", floor: 2 });
  expect(first.task.risks).toEqual(["atomic changes", "duplicate effects"]);
  expect(turn("Perfecto, sigue adelante.").task).toEqual(first.task);
  expect(turn("Sí, continúa, por favor").task).toEqual(first.task);
  expect(turn("Continúa, pero cambia solo la etiqueta de reservas concurrentes.")).toMatchObject({
    kind: "edit", floor: 1, task: { timestamp: 4 },
  });
  const report = turn("Build a read-only table of duplicate charges and concurrent reservations.");
  expect(report.task.risks).toBeUndefined();
  expect(report.floor).toBe(2);
  expect(turn("Renombra el módulo y añade aislamiento de estado por usuario y copias defensivas.")).toMatchObject({
    kind: "code", floor: 2, task: { risks: ["state isolation", "shared references"] },
  });
  expect(turn("Write tests to prevent concurrent writes and duplicated charges.")).toMatchObject({
    kind: "test", floor: 2, task: { risks: ["concurrent writes", "duplicate effects"] },
  });
});

test("a tool loop requires identical operations with no intervening progress", async () => {
  await sdk("plain", { async afterPrompt(session) {
    const initial = session.messages.findLast(m => m.role === "assistant")!;
    const context: Context = { messages: [{ role: "user", timestamp: 1, content: "Implement validation" }] };
    const append = (name: string, args: Record<string, unknown>, error?: string) => {
      const index = context.messages.length;
      const outcome = result(name, index, !!error);
      if (error) outcome.content = [{ type: "text", text: error }];
      context.messages.push({ ...initial, stopReason: "toolUse", content: [
        { type: "toolCall", name, arguments: args, id: outcome.toolCallId },
      ] }, outcome);
      return deriveCall(context).repetitions;
    };
    expect(append("write", { path: "a", content: "one" })).toBe(1);
    expect(append("write", { content: "one", path: "a" })).toBe(2);
    expect(append("write", { path: "a", content: "two" })).toBe(1);
    append("check", {});
    append("edit", { path: "a" });
    expect(append("check", {})).toBe(1);
    context.messages.push({ role: "user", timestamp: 10, content: "Run again" });
    expect(append("check", {})).toBe(1);
    append("read", { path: "a" });
    expect(append("read", { path: "a" })).toBe(0);
    append("unavailable", {}, "bad input");
    expect(append("unavailable", {}, "different error")).toBe(1);
    expect(append("unavailable", {}, "different error")).toBe(2);
    expect(deriveCall(context)).toMatchObject({ stage: "recover", kind: "debug" });
  } });
});

test("an older resolved failure cannot mask a new failed verification", () => {
  const context: Context = { messages: [
    { role: "user", timestamp: 1, content: "Implement validation" },
    result("check", 2, true), result("edit", 3), result("test", 4),
  ] };
  expect(deriveCall(context).stage).toBe("verify");
  expect(deriveCall(context).failure).toBeUndefined();
  context.messages.push(result("verify", 5, true));
  expect(deriveCall(context)).toMatchObject({ stage: "recover", floor: 2, failure: "verification" });
  context.messages.push(result("test", 6, true));
  expect(deriveCall(context)).toMatchObject({ stage: "recover", floor: 3 });
});

test("recovery uses the newest unresolved evidence, not words quoted by failing tests", () => {
  const context: Context = { messages: [{ role: "user", content: "Implement validation", timestamp: 1 }] };
  const fail = (toolName: string, text: string) => {
    const msg = result(toolName, context.messages.length + 1, true);
    msg.content = [{ type: "text", text }];
    context.messages.push(msg);
    return deriveCall(context);
  };
  expect(fail("check", "Error: spawn vitest ENOENT")).toMatchObject({ stage: "environment", kind: "code", floor: 2 });
  expect(fail("test", "bash: line 1: bun: command not found")).toMatchObject({ stage: "environment", floor: 2 });
  expect(fail("test", 'Expected "command not found", got "not found"')).toMatchObject({ stage: "recover", floor: 2, failure: "verification" });
  expect(fail("bash", "src/index.ts(1,2): error TS2345: incompatible type")).toMatchObject({ floor: 3, failure: "verification" });
  expect(fail("read", "Tool red not found. Did you mean read?")).toMatchObject({ floor: 2, failure: "invocation" });
  expect(fail("edit", 'Validation failed for tool "edit": invalid JSON')).toMatchObject({ floor: 3, failure: "invocation" });
  expect(fail("write", "ENOSPC: no space left on device")).toMatchObject({ stage: "environment", floor: 2 });
  context.messages.push(result("test", 9));
  expect(deriveCall(context).failure).toBeUndefined();
  expect(fail("read", "ENOENT: no such file or directory, open index.ts").failure).toBe("tool");
  expect(fail("bash", "AssertionError [ERR_ASSERTION]: mismatch").failure).toBe("verification");
});

test("quota orders windows by remaining pace, with hard denials and no fabricated remaining balance", () => {
  const now = Date.UTC(2026, 0, 5);
  const day = 86_400_000;
  const reports: UsageReport[] = [["fireworks", .1, 24], ["codex", .8, 3], ["claude", .6, 2], ["pass", .9, 20]].map(([provider, remaining, resets]) => ({
    provider: String(provider), fetchedAt: now,
    limits: [{ id: "month", label: "Monthly", scope: { provider: String(provider) },
      window: { id: "month", label: "Monthly", durationMs: 30 * day, resetsAt: now + Number(resets) * day },
      amount: { unit: "percent", remainingFraction: Number(remaining) } }],
  }));
  const windows = normalizeQuota(reports, now);
  const read = (provider: string, at = now, reservePct = 0, reserveMode: "soft" | "strict" = "soft") =>
    quotaFor(windows, { provider, modelId: "shared" }, at, { reservePct, reserveMode });
  const order = ["fireworks", "codex", "claude", "pass"].sort((a, b) => read(b).score - read(a).score);
  expect(order).toEqual(["claude", "codex", "pass", "fireworks"]);
  expect(read("unknown")).toEqual({ mode: "unknown", admitted: true, score: .15 });
  expect(read("unknown", now, 10, "strict").admitted).toBe(false);
  expect(read("fireworks", now, 10, "strict").admitted).toBe(false);
  expect(read("fireworks", now, 10)).toMatchObject({ score: 0, admitted: true });
  expect(read("claude", now + 3 * day).mode).toBe("stale");
  reports[0]!.limits[0]!.status = "exhausted";
  expect(quotaFor(normalizeQuota(reports, now), { provider: "fireworks", modelId: "shared" }, now + day, { reservePct: 0, reserveMode: "soft" })).toMatchObject({ mode: "exhausted", admitted: false });
});

test("concurrent ledger owners cannot both reserve $0.70 against $1; unknown charge stays reserved", () => {
  const dir = mkdtempSync(join(process.env.HOME!, "ledger-"));
  const worker = `import { UsageLedger } from ${JSON.stringify(new URL("../../src/runtime/ledger.ts", import.meta.url).pathname)};
    const db = new UsageLedger(process.env.TEST_LEDGER);
    const id = db.reserve({ provider: 'fixture', budget: { period: 'day', maxUsd: 1, reserveUsd: 0, reserveFor: [] }, kind: 'code', now: 1_767_571_200_000, maxUsd: .70, purpose: 'routing' });
    if (id) db.settle(id, { state: 'uncertain' });
    db.close(); console.log(id ? 'reserved' : 'denied');`;
  try {
    // Initialize the shared database before the independent contenders start.
    new UsageLedger(dir).close();
    const processes = Array.from({ length: 2 }, () => Bun.spawn([process.execPath, "-e", worker], {
      env: { ...process.env, TEST_LEDGER: dir }, stdout: "pipe", stderr: "inherit",
    }));
    return Promise.all(processes.map(async process => {
      const output = (await new Response(process.stdout).text()).trim();
      expect(await process.exited).toBe(0);
      return output;
    })).then(results => {
      expect(results.sort()).toEqual(["denied", "reserved"]);
    }).finally(() => rmSync(dir, { recursive: true, force: true }));
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
});

test("output room overrides stickiness only up to the requested length and available cap", async () => {
  await sdk("plain", {
    async afterPrompt(session) {
      const first = session.modelRegistry.find(A, "shared")!;
      const other = session.modelRegistry.find(B, "shared")!;
      const candidates = [chatCandidate(first)!, chatCandidate(other)!];
      const policy = policySchema.parse({ version: 1, providers: Object.fromEntries([first, other].map(m => [m.provider, {
        enabled: true, billing: "subscription", coverage: "included", originHash: modelOrigin(m.baseUrl)!.originHash,
      }])), models: { [`${A}/shared`]: { tier: 3, speed: 1 }, [`${B}/shared`]: { tier: 3, speed: 0 } } });
      const choose = (content: string, outputCap?: number, blocked?: string) => {
        const context: Context = { messages: [{ role: "user", timestamp: 1, content }] };
        return selectRoutes({ policy, context, need: deriveCall(context), candidates, outputCap,
          previous: { key: `${A}/shared`, held: 0 }, tokenizer: m => new Tokenizer(m),
          quota: c => ({ mode: "unknown", admitted: c.model.provider !== blocked, score: .15 }) })[0]?.model.provider;
      };
      const long = "Implementa el proyecto completo con pruebas";
      expect(choose(long)).toBe(B);
      expect(choose("Return 6000 output tokens")).toBe(B);
      expect(choose("Return 4096 tokens")).toBe(A);
      expect(choose(long, 3072)).toBe(A);
      expect(choose(long, undefined, B)).toBe(A);
      policy.routing.outputTokenCap = 2048;
      expect(choose(long)).toBe(A);
    },
  });
});

test("only unreconciled signed tools bind the route; completed batches from multiple models are portable", async () => {
  await sdk("plain", {
    async afterPrompt(session) {
      const first = session.modelRegistry.find(A, "shared")!;
      const other = session.modelRegistry.find(B, "shared")!;
      const policy = policySchema.parse({
        version: 1,
        providers: Object.fromEntries([first, other].map(model => [model.provider, {
          enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true,
          originHash: modelOrigin(model.baseUrl)!.originHash,
        }])),
        models: { [`${A}/shared`]: { tier: 3, enabled: true, speed: .1 }, [`${B}/shared`]: { tier: 3, enabled: true, speed: .95 } },
      });
      const context: Context = { messages: [
        { role: "user", content: "Fix a typo", timestamp: 1 },
        { role: "assistant", api: first.api, provider: first.provider, model: first.id, timestamp: 2, stopReason: "toolUse",
          usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
          content: [{ type: "toolCall", name: "test", id: "fixture-3", arguments: {}, thoughtSignature: "opaque-fixture" }] },
        result("test", 3),
      ] };
      const decide = (blocked?: string) => selectRoutes({
        policy, context, need: deriveCall(context), candidates: [chatCandidate(first)!, chatCandidate(other)!],
        tokenizer: model => new Tokenizer(model), quota: c => ({ mode: "unknown", admitted: c.key !== blocked, score: .15 }),
      });
      const assistant = context.messages[1]!;
      if (assistant.role !== "assistant") throw new Error("Missing tool batch");
      expect(decide()[0]?.key).toBe(`${B}/shared`);
      expect(decide(`${A}/shared`).map(route => route.key)).toEqual([`${B}/shared`]);
      assistant.content.push({ type: "toolCall", name: "check", id: "fixture-4", arguments: {}, rawBlock: "original" });
      expect(decide().map(route => route.key)).toEqual([`${A}/shared`]);
      expect(decide(`${A}/shared`)).toEqual([]);
      context.messages.push(result("check", 4, true));
      expect(decide()[0]?.key).toBe(`${B}/shared`);
      context.messages.push({ ...assistant, provider: B, api: other.api, model: other.id, content: [
        { type: "toolCall", name: "edit", id: "fixture-5", arguments: { path: "test" }, customWireName: "apply_patch" },
      ] }, result("edit", 5));
      expect(decide().map(route => route.key).sort()).toEqual([`${A}/shared`, `${B}/shared`]);
      context.messages.splice(2);
      assistant.content = [{ type: "toolCall", name: "read", id: "fixture-3", arguments: {} }];
      policy.models[`${A}/shared`] = { tier: 2, enabled: true, speed: 1 };
      context.messages[2] = result("read", 3, true);
      expect(decide()[0]?.key).toBe(`${A}/shared`);
      context.messages[2] = result("check", 3, true);
      expect(decide()[0]?.key).toBe(`${B}/shared`);
      expect(decide(`${B}/shared`).map(route => route.key)).toEqual([`${A}/shared`]);
      assistant.content = [{ type: "toolCall", name: "read", id: "fixture-3", arguments: {}, thoughtSignature: "bound" }];
      // ID alone cannot pair a read with the result of a different tool.
      expect(decide().map(route => route.key)).toEqual([`${A}/shared`]);
    },
  });
});

test("Shadow recommends only the permitted route while the native manual provider still serves every request", async () => {
  const { trace, notices } = await sdk("plain", {
    launcher: true, model: `${A}/shared`,
    async afterPrompt(session) {
      const store = new PolicyStore(session.sessionManager.getCwd());
      store.save(store.read(), policySchema.parse({ version: 1, providers: {
        [B]: { enabled: true, billing: "subscription", coverage: "capped-plan", hardCapConfirmed: true, originHash: modelOrigin(`https://${B}.invalid`)!.originHash },
      }, models: { [`${B}/shared`]: { enabled: true, tier: 3 } } }));
      await session.prompt("/auto shadow on");
      await session.prompt("Fix a typo");
      expect(session.model?.provider).toBe(A);
    },
  });
  expect(trace.filter(entry => entry.event === "alias")).toEqual([]);
  expect(trace.filter(entry => entry.event === "send").map(entry => entry.provider)).toEqual([A, A]);
  expect(notices).toEqual([expect.stringContaining(`Would use ${B}/shared`)]);
});
