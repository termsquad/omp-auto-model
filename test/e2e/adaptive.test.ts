import { expect, test } from "bun:test";
import { cli, cliHandoff } from "../fixtures/cli-contract";
import { A, ALIAS, B } from "../fixtures/omp-contract";

test("published CLI routes both inferences and retains the effect once", () => {
  const { trace, status, stdout, stderr } = cli("continuity");
  expect({ status, stdout, stderr, trace }).toMatchObject({ status: 0, stdout: expect.stringContaining(`Finished on ${B}`) });
  const id = trace.find(e => e.event === "session")?.id;
  expect(id).toBeString();
  expect(trace.filter(e => e.event === "effect")).toEqual([{ event: "effect", id: "call_contract_7" }]);
  expect(trace.filter(e => e.event === "send")).toEqual([
    expect.objectContaining({ provider: A, id, role: "main", effort: "low", calls: [], results: [] }),
    expect.objectContaining({ provider: B, id, role: "main", effort: "high", calls: ["call_contract_7"], results: ["call_contract_7"] }),
  ]);
  expect(trace.filter(e => e.event === "turn")).toEqual([
    expect.objectContaining({ provider: A, selected: `${ALIAS}/auto`, usage: 1 }),
    expect.objectContaining({ provider: B, selected: `${ALIAS}/auto`, usage: 1 }),
  ]);
}, 15_000);

for (const scenario of ["handoff-prearmed", "handoff-new", "handoff-transform", "handoff-flag"] as const) {
  test(`SDK launcher keeps Auto across ${scenario} with the native RPC front end`, async () => {
    const { trace, side, marker, persistedPreferencesChanged } = await cliHandoff(scenario, true);
    expect(persistedPreferencesChanged).toBe(false);
    expect(trace.filter(e => ["fixture-error", "stopped", "external-handoff", "intercepted"].includes(e.event))).toEqual([]);
    expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual([A, A, A, A]);
    expect(trace.findLast(e => e.event === "send")?.results).toEqual(["call_contract_todo", "call_contract_7", "call_contract_done"]);
    expect(trace.filter(e => e.event === "write-effect")).toEqual([{ event: "write-effect", id: "call_contract_7" }]);
    expect(marker).toBe("written once\n");
    expect(trace.filter(e => e.event === "turn").at(-1)).toMatchObject({ selected: `${ALIAS}/auto`, stop: "stop" });
    expect(side).toMatchObject({ cancelled: false, output: expect.stringContaining("side finished") });
  }, 23_000);
}

for (const [scenario, outsideAlias] of [
  ["handoff-config", true],
  ["handoff-suppressed", false],
  ["handoff-new", true],
  ["handoff-input", false],
  ["handoff-transform", true],
  ["handoff-prearmed", true],
  ["handoff-disarmed", false],
] as const) {
  test(`Prewalk exclusion probe: ${scenario}`, async () => {
    const { trace, side, marker } = await cliHandoff(scenario);
    expect(marker).toBe("written once\n");
    expect(trace.filter(e => e.event === "fixture-error" || e.event === "stopped")).toEqual([]);
    expect(trace.find(e => e.event === "session")).toMatchObject({
      selected: ["handoff-prearmed", "handoff-disarmed"].includes(scenario) ? `${A}/shared` : `${ALIAS}/auto`,
      prewalkEnabled: ["handoff-config", "handoff-suppressed", "handoff-new"].includes(scenario),
    });
    expect(trace.find(e => e.event === "start")?.selected).toBe(`${ALIAS}/auto`);
    expect(trace.filter(e => e.event === "intercepted")).toEqual(
      scenario === "handoff-input" ? Array(3).fill({ event: "intercepted", source: "rpc" }) : [],
    );
    expect(trace.filter(e => e.event === "write-effect")).toEqual([{ event: "write-effect", id: "call_contract_7" }]);
    if (scenario === "handoff-new") {
      const sessions = trace.filter(e => e.event === "session").map(e => e.id);
      expect(new Set(sessions).size).toBe(2);
      expect(trace.find(e => e.event === "alias")?.id).toBe(sessions.at(-1));
    }
    expect(trace.some(e => e.event === "external-handoff" && e.role === "prewalk")).toBe(outsideAlias);
    expect(trace.some(e => e.event === "physical-dispatch" && e.provider === B)).toBe(outsideAlias);
    if (!outsideAlias) {
      const sends = trace.filter(e => e.event === "send");
      expect(sends.map(e => e.provider)).toEqual([A, A, A, A]);
      expect(sends.at(-1)?.results).toEqual(["call_contract_todo", "call_contract_7", "call_contract_done"]);
      expect(trace.filter(e => e.event === "turn").at(-1)).toMatchObject({ selected: `${ALIAS}/auto`, stop: "stop" });
    }
    expect(side).toMatchObject({ cancelled: false, output: expect.stringContaining("side finished") });
  }, 13_000);
}

for (const scenario of ["handoff-throw", "handoff-abort"] as const) {
  test(`published CLI native /prewalk: ${scenario}`, async () => {
    const { trace, side } = await cliHandoff(scenario);
    expect(trace).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "session", prewalkEnabled: false, autoPrewalk: "off", selected: `${ALIAS}/auto` }),
      { event: "external-handoff", provider: B, role: "prewalk" },
    ]));
    expect(trace.filter(e => e.event === "write-effect")).toEqual([{ event: "write-effect", id: "call_contract_7" }]);
    expect(trace.filter(e => e.event === "alias")).toHaveLength(2);
    if (scenario === "handoff-throw") {
      expect(trace.filter(e => e.event === "payload-throw" || e.event === "physical-dispatch")).toEqual([
        { event: "payload-throw", provider: B }, { event: "physical-dispatch", provider: B },
        { event: "payload-throw", provider: B }, { event: "physical-dispatch", provider: B },
      ]);
      expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual([A, A, B, B]);
      expect(side).toMatchObject({ cancelled: false, output: expect.stringContaining("side finished") });
    } else {
      expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual([A, A]);
      expect(side).toMatchObject({ cancelled: true });
    }
  }, 13_000);
}
