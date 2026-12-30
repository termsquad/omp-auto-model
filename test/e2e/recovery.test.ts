import { expect, test } from "bun:test";
import { join } from "node:path";
import { cli } from "../fixtures/cli-contract";
import { A, B } from "../fixtures/omp-contract";

test("omp-auto starts from the saved model pool and routes in the native CLI", () => {
  const launcher = process.env.OMP_AUTO_INSTALLED_BINARY ?? join(import.meta.dir, "../../src/cli.ts");
  const { trace, status, stdout } = cli("quota", [], launcher);
  expect(status).toBe(0);
  expect(stdout).toContain(`Finished on ${B}`);
  expect(trace.filter(entry => entry.event === "effect")).toEqual([{ event: "effect", id: "call_contract_7" }]);
  const sends = trace.filter(entry => entry.event === "send" && entry.role === "main");
  expect(sends.map(entry => entry.provider)).toEqual([A, A, B]);
  expect(sends.at(-1)?.results).toEqual(["call_contract_7"]);
  expect(new Set(sends.map(entry => entry.id)).size).toBe(1);
}, 25_000);

for (const scenario of ["quota", "partial", "revoked"]) {
  test(`published CLI: ${scenario} after the tool effect`, () => {
    const { trace, status, stdout, stderr } = cli(scenario);
    expect(trace.filter(e => e.event === "effect")).toEqual([{ event: "effect", id: "call_contract_7" }]);
    expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual(scenario === "quota" ? [A, A, B] : [A, A]);
    expect(trace.filter(e => e.event === "error")).toEqual([
      { event: "error", provider: A, status: 402, committed: scenario === "partial" },
    ]);
    if (scenario === "quota") {
      expect({ status, stdout, stderr }).toMatchObject({ status: 0, stdout: expect.stringContaining(`Finished on ${B}`) });
      expect(trace.filter(e => e.provider === B && e.event === "send")).toEqual([
        expect.objectContaining({ calls: ["call_contract_7"], results: ["call_contract_7"] }),
      ]);
    } else {
      expect(trace.filter(e => e.event === "turn").at(-1)?.stop).toBe("aborted");
      expect({ status, stdout, stderr }).not.toMatchObject({ status: 0 });
    }
  }, 15_000);
}
