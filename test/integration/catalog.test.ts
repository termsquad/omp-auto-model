import { expect, test } from "bun:test";
import { A, ALIAS, B } from "../fixtures/omp-contract";
import { sdk } from "../fixtures/sdk-contract";

for (const [scope, allowed, expected] of [
  [undefined, [B], [B]], [[], [B], [B]], [[], [], []],
  [[`${ALIAS}/auto`, `${A}/*`], [B], []], [[`${ALIAS}/auto`, `${A}/*`], [A], [A]],
  [[`${ALIAS}/auto`], [A, B], []],
] as const) {
  test(`SDK scope ${JSON.stringify(scope)} and pool ${JSON.stringify(allowed)}`, async () => {
    const { trace } = await sdk("plain", { scope, allowed: [...allowed] });
    if (scope === undefined || scope.length === 0) {
      expect(trace.find(e => e.event === "scope")?.models?.toSorted()).toEqual([`${A}/shared`, `${B}/shared`, `${ALIAS}/auto`].sort());
    }
    expect(trace.filter(e => e.event === "send").map(e => e.provider)).toEqual([...expected]);
    expect(trace.filter(e => e.event === "fixture-error")).toEqual([]);
  });
}
