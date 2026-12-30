import { expect, test } from "bun:test";
import { A, ALIAS, B } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

test("same SDK session sends the tool result to the next physical model", async () => {
  const { trace, model, sessionId, messages } = await sdk("continuity");
  expect(trace.filter(e => e.event === "fixture-error" || e.event === "stopped")).toEqual([]);
  expect(trace.filter(e => e.event === "effect")).toEqual([{ event: "effect", id: "call_contract_7" }]);
  expect(trace.filter(e => e.event === "send")).toEqual([
    expect.objectContaining({ provider: A, id: sessionId, role: "main", effort: "low", calls: [], results: [] }),
    expect.objectContaining({ provider: B, id: sessionId, role: "main", effort: "high", calls: ["call_contract_7"], results: ["call_contract_7"] }),
  ]);
  expect(model).toMatchObject({ provider: ALIAS, id: "auto", contextWindow: 1_000_000, maxTokens: 131_072 });
  expect(messages.filter(m => m.role === "assistant")).toEqual([
    expect.objectContaining({ provider: A, model: "shared", usage: expect.objectContaining({ output: 1 }) }),
    expect.objectContaining({ provider: B, model: "shared", usage: expect.objectContaining({ output: 1 }) }),
  ]);
});

test("the launcher keeps the 1M envelope, admits the large route and delivers 131072 output tokens of headroom", async () => {
  const request = " word".repeat(200_000);
  const { trace, messages, model } = await sdk("large", { launcher: true, prompt: request });
  expect(trace.filter(e => e.event === "compact" || e.event === "stopped")).toEqual([]);
  expect(model).toMatchObject({ provider: ALIAS, contextWindow: 1_000_000, maxTokens: 131_072 });
  expect(trace.filter(e => e.event === "alias")).toMatchObject([{ window: 1_000_000 }]);
  expect(trace.filter(e => e.event === "send")).toMatchObject([{ provider: B, maxTokens: 131_072, effort: "high" }]);
  expect(messages.some(m => m.role === "user" && typeof m.content !== "string" && m.content.some(block => block.type === "text" && block.text.includes(request.trim())))).toBe(true);
});

test("an idle reselection after provider re-registration expands the active model in the same session", async () => {
  const { trace, sessionId, hostErrors } = await sdk("resize", {
    launcher: true,
    allowed: [B],
    async afterPrompt(session) {
      expect(session.model?.maxTokens).toBe(4_096);
      await session.prompt("/contract-resize");
      expect(session.model?.maxTokens).toBe(131_072);
      await session.prompt("Use the expanded envelope");
    },
  });
  expect(hostErrors).toEqual([]);
  expect(trace.filter(e => e.event === "alias")).toMatchObject([
    { id: sessionId, window: 32_768 }, { id: sessionId, window: 1_000_000 },
  ]);
  expect(trace.filter(e => e.event === "send")).toMatchObject([
    { id: sessionId, provider: B, maxTokens: 4_096 }, { id: sessionId, provider: B, maxTokens: 131_072 },
  ]);
});

test("simultaneous launcher sessions never use one another's model pool or context", async () => {
  const [a, b] = await Promise.all([
    sdk("plain", { launcher: true, allowed: [A], prompt: "Session A" }),
    sdk("plain", { launcher: true, allowed: [B], prompt: "Session B" }),
  ]);
  expect(a.sessionId).not.toBe(b.sessionId);
  expect(a.trace.filter(e => e.event === "send")).toMatchObject([{ provider: A, id: a.sessionId }]);
  expect(b.trace.filter(e => e.event === "send")).toMatchObject([{ provider: B, id: b.sessionId }]);
});

test("an SDK transport session id override cannot borrow the main session context", async () => {
  const { trace } = await sdk("plain", { providerSessionId: "unmatched-provider-session" });
  expect(trace.filter(e => e.event === "stopped")).toEqual([{ event: "stopped", why: "session identity" }]);
  expect(trace.filter(e => e.event === "send")).toEqual([]);
});
