import { expect, test } from "bun:test";
import { A, B } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

test("a manually selected physical model does not go through the alias", async () => {
  const { trace, model } = await sdk("plain", { model: `${B}/shared` });
  expect(model?.provider).toBe(B);
  expect(trace.filter(e => e.event === "alias")).toEqual([]);
  expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual([B]);
});

test("cancellation with a physical request pending does not retry or create an effect", async () => {
  const { trace } = await sdk("cancel");
  expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual([A]);
  expect(trace.filter(e => e.event === "effect")).toEqual([]);
  expect(trace.filter(e => e.event === "stopped")).toEqual([{ event: "stopped", why: "cancelled" }]);
  expect(trace.filter(e => e.event === "turn").at(-1)?.stop).toBe("aborted");
});

test("native late Prewalk: payload hook exceptions do not veto physical dispatch", async () => {
  const { trace, sideResult } = await sdk("handoff-throw", { allowed: [A] });
  expect(trace).toEqual(expect.arrayContaining([
    { event: "write-effect", id: "call_contract_7" },
    { event: "external-handoff", provider: B, role: "prewalk" },
    { event: "payload-throw", provider: B },
    { event: "physical-dispatch", provider: B },
  ]));
  expect(sideResult).toMatchObject({ cancelled: false, output: expect.stringContaining("side finished") });
});

test("native late Prewalk: context abort prevents the physical send but cancels an independent shell operation", async () => {
  const { trace, sideResult } = await sdk("handoff-abort", { allowed: [A] });
  expect(trace).toEqual(expect.arrayContaining([
    { event: "write-effect", id: "call_contract_7" },
    { event: "external-handoff", provider: B, role: "prewalk" },
  ]));
  expect(trace.filter(e => e.event === "write-effect")).toHaveLength(1);
  expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual([A, A]);
  expect(sideResult).toMatchObject({ cancelled: true });
});

test("SDK armPrewalk bypasses input and suppressAutoPrewalk during the main run", async () => {
  const { trace, sideResult } = await sdk("handoff-input", { allowed: [A] });
  expect(trace.filter(e => e.event === "intercepted")).toHaveLength(0);
  expect(trace.filter(e => e.event === "write-effect")).toEqual([{ event: "write-effect", id: "call_contract_7" }]);
  expect(trace).toContainEqual({ event: "external-handoff", provider: B, role: "prewalk" });
  expect(trace).toContainEqual({ event: "physical-dispatch", provider: B });
  expect(sideResult).toMatchObject({ cancelled: false, output: expect.stringContaining("side finished") });
});
