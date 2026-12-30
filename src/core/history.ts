import type { Candidate } from "../host/catalog";
import type { Route } from "./decision";

interface Timing { ttftMs?: number; tps?: number }
interface Samples { outcomes: boolean[]; successes: number; timings: Map<Route["effort"], Timing> }
const average = (previous: number | undefined, current: number) => previous === undefined ? current : previous * .8 + current * .2;
export function routeIdentity({ key, coverage, model }: Candidate): string {
  return JSON.stringify([key, coverage.originHash, model.api, model.requestModelId, model.identity?.revision]);
}

// A router owns this history; it is never shared between profiles or saved to disk.
export class RouteHistory {
  #samples = new Map<string, Samples>();
  clear() { this.#samples.clear(); }
  record(candidate: Candidate, effort: Route["effort"], ok: boolean, ttftMs?: number, tokens?: number, totalMs?: number) {
    const key = routeIdentity(candidate);
    let data = this.#samples.get(key);
    if (!data) {
      data = { outcomes: [], successes: 0, timings: new Map() };
      this.#samples.set(key, data);
    }
    if (data.outcomes.length === 20 && data.outcomes.shift()) data.successes--;
    data.outcomes.push(ok);
    if (!ok) return;
    data.successes++;
    if (!ttftMs || !Number.isFinite(ttftMs) || ttftMs <= 0) return;
    const timing = data.timings.get(effort) ?? {};
    timing.ttftMs = average(timing.ttftMs, ttftMs);
    if (totalMs && totalMs > ttftMs && tokens && tokens > 1 && Number.isFinite(tokens) && Number.isFinite(totalMs)) {
      timing.tps = average(timing.tps, (tokens - 1) * 1000 / (totalMs - ttftMs));
    }
    data.timings.set(effort, timing);
  }
  sample(candidate: Candidate, effort: Route["effort"]) {
    const data = this.#samples.get(routeIdentity(candidate));
    return { ...data?.timings.get(effort), reliability: data ? (data.successes + 4) / (data.outcomes.length + 5) : .8 };
  }
}
