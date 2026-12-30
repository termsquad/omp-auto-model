import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ProviderPolicy, TaskKind } from "../core/policy";

const DAY = 86_400_000;
export type Budget = NonNullable<ProviderPolicy["budget"]>;
const micro = (usd: number) => Math.ceil(usd * 1_000_000);

function periodStart(period: Budget["period"], now: number): number {
  if (period === "5h") return now - 5 * 3_600_000 + 1;
  const midnight = Math.floor(now / DAY) * DAY;
  if (period === "day") return midnight;
  const date = new Date(midnight);
  if (period === "week") return midnight - ((date.getUTCDay() + 6) % 7) * DAY;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

export class UsageLedger {
  #db: Database;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.#db = new Database(join(directory, "usage.sqlite"));
    this.#db.run("PRAGMA busy_timeout = 1500");
    this.#db.run(`CREATE TABLE IF NOT EXISTS attempts(
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, stamp INTEGER NOT NULL,
      amount INTEGER NOT NULL, state TEXT NOT NULL, purpose TEXT NOT NULL
    ) STRICT`);
    this.#db.run("CREATE INDEX IF NOT EXISTS attempts_scope ON attempts(provider, stamp)");
    this.#db.run("CREATE INDEX IF NOT EXISTS attempts_purpose ON attempts(purpose, stamp)");
  }

  /** Amounts are integer microUSD. Do not mix unknown charges with settled spend. */
  totals(provider: string, period: Budget["period"], now = Date.now()) {
    return this.#db.query<{
      requests: number; judgments: number; recovery: number; settled: number; reserved: number; uncertain: number; unresolved: number;
    }, [string, number]>(`SELECT COUNT(*) AS requests,
      COUNT(*) FILTER (WHERE purpose='classification') AS judgments,
      COUNT(*) FILTER (WHERE purpose='recovery') AS recovery,
      COALESCE(SUM(amount) FILTER (WHERE state='settled'),0) AS settled,
      COALESCE(SUM(amount) FILTER (WHERE state='reserved'),0) AS reserved,
      COALESCE(SUM(amount) FILTER (WHERE state='uncertain'),0) AS uncertain,
      COUNT(*) FILTER (WHERE state='uncertain') AS unresolved
      FROM attempts WHERE provider=? AND stamp>=? AND state!='released'`).get(provider, periodStart(period, now))!;
  }

  reserve(input: { provider: string; budget: Budget; kind: TaskKind; now: number; maxUsd?: number; purpose: "routing" | "recovery" | "classification"; classifierPerHour?: number }): string | undefined {
    const { provider, budget, kind, now, maxUsd, purpose } = input;
    if (!Number.isSafeInteger(now) || (budget.maxUsd !== undefined && maxUsd === undefined)) return;
    const amount = micro(maxUsd ?? 0);
    if (!Number.isSafeInteger(amount) || amount < 0) return;
    const start = periodStart(budget.period, now);
    const ceiling = budget.maxUsd === undefined ? Infinity : Math.floor(budget.maxUsd * 1_000_000) -
      (budget.reserveFor.includes(kind) ? 0 : micro(budget.reserveUsd));
    return this.#db.transaction(() => {
      if (purpose === "classification") {
        const hour = this.#db.query<{ count: number }, [number]>(
          "SELECT COUNT(*) AS count FROM attempts WHERE purpose='classification' AND state!='released' AND stamp>?",
        ).get(now - 3_600_000)!;
        if (hour.count >= (input.classifierPerHour ?? 0)) return;
      }
      const totals = this.#db.query<{ amount: number; count: number; ordinary: number }, [string, number]>(
        `SELECT COALESCE(SUM(amount),0) AS amount, COUNT(*) AS count, COUNT(*) FILTER (WHERE purpose!='recovery') AS ordinary
         FROM attempts WHERE provider=? AND stamp>=? AND state!='released'`,
      ).get(provider, start)!;
      const limit = budget.maxRequests ?? Infinity;
      if (totals.amount + amount > ceiling || totals.count >= limit) return;
      if (purpose !== "recovery" && totals.ordinary >= limit - (budget.reserveRecoveryRequests ?? 0)) return;
      const id = crypto.randomUUID();
      this.#db.run("INSERT INTO attempts VALUES (?, ?, ?, ?, 'reserved', ?)", [id, provider, now, amount, purpose]);
      return id;
    }).immediate();
  }

  settle(id: string, outcome: { state: "released" | "uncertain" } | { state: "settled"; usd: number }): void {
    if (outcome.state === "settled") {
      const amount = micro(outcome.usd);
      if (Number.isSafeInteger(amount) && amount >= 0) {
        this.#db.run("UPDATE attempts SET state='settled', amount=? WHERE id=? AND state IN ('reserved', 'uncertain')", [amount, id]);
        return;
      }
      outcome = { state: "uncertain" };
    }
    if (outcome.state === "released") {
      this.#db.run("UPDATE attempts SET state='released' WHERE id=? AND state IN ('reserved', 'uncertain')", [id]);
    } else {
      this.#db.run("UPDATE attempts SET state='uncertain' WHERE id=? AND state='reserved'", [id]);
    }
  }

  close(): void { this.#db.close(); }
}
