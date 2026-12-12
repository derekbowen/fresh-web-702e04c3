/**
 * An in-memory InventoryStore with the same semantics as the Supabase one: the engine's tests, the
 * performance benchmark and dry runs on a laptop use it. `fail` makes a chosen operation throw, to simulate
 * the database going away mid-run. Pure module.
 */
import type { InventoryStore, RunRecord, StoredRow, StoredState } from "./engine.ts";
import type { ProviderName } from "./model.ts";

export type MemoryRow = StoredRow & {
  active: boolean;
  firstSeenAt: string;
  lastChangedAt: string;
  deactivatedAt: string | null;
  lastRunId: string;
};

export class MemoryStore implements InventoryStore {
  rows = new Map<string, MemoryRow>();
  runs: RunRecord[] = [];
  lock: { owner: string; expiresAt: number } | null = null;
  fail: Partial<Record<"upsert" | "deactivate" | "readState" | "startRun", number>> = {};
  clock: () => number = () => Date.now();
  writes = { upserts: 0, deactivations: 0 };

  private key(provider: ProviderName, id: string) {
    return `${provider}|${id}`;
  }

  private maybeFail(op: keyof MemoryStore["fail"]) {
    const n = this.fail[op];
    if (n === undefined) return;
    if (n <= 0) throw new Error(`simulated ${op} failure`);
    this.fail[op] = n - 1;
  }

  async acquireLock(owner: string, ttlSeconds: number) {
    const t = this.clock();
    if (this.lock !== null && this.lock.expiresAt > t && this.lock.owner !== owner) return false;
    this.lock = { owner, expiresAt: t + ttlSeconds * 1000 };
    return true;
  }

  async renewLock(owner: string, ttlSeconds: number) {
    if (this.lock === null || this.lock.owner !== owner) return false;
    this.lock.expiresAt = this.clock() + ttlSeconds * 1000;
    return true;
  }

  async releaseLock(owner: string) {
    if (this.lock?.owner === owner) this.lock = null;
  }

  async startRun(run: RunRecord) {
    this.maybeFail("startRun");
    this.runs.push(structuredClone(run));
  }

  async finishRun(run: RunRecord) {
    const i = this.runs.findIndex((r) => r.runId === run.runId);
    if (i >= 0) this.runs[i] = structuredClone(run);
    else this.runs.push(structuredClone(run));
  }

  async readState(provider: ProviderName) {
    this.maybeFail("readState");
    const out = new Map<string, StoredState>();
    for (const r of this.rows.values())
      if (r.provider === provider) out.set(r.providerId, { hash: r.hash, active: r.active });
    return out;
  }

  async upsert(rows: StoredRow[], runId: string, at: string) {
    this.maybeFail("upsert");
    for (const row of rows) {
      const k = this.key(row.provider, row.providerId);
      const before = this.rows.get(k);
      this.rows.set(k, {
        ...structuredClone(row),
        active: true,
        firstSeenAt: before?.firstSeenAt ?? at,
        lastChangedAt: at,
        deactivatedAt: null,
        lastRunId: runId,
      });
      this.writes.upserts += 1;
    }
  }

  async deactivate(provider: ProviderName, ids: string[], runId: string, at: string) {
    this.maybeFail("deactivate");
    for (const id of ids) {
      const r = this.rows.get(this.key(provider, id));
      if (r && r.active) {
        r.active = false;
        r.deactivatedAt = at;
        r.lastRunId = runId;
        this.writes.deactivations += 1;
      }
    }
  }

  async lastHighWaterMark(provider: ProviderName) {
    for (let i = this.runs.length - 1; i >= 0; i -= 1) {
      const r = this.runs[i];
      if (
        r.provider === provider &&
        (r.status === "success" || r.status === "success_with_warnings") &&
        r.highWaterMark
      )
        return r.highWaterMark;
    }
    return null;
  }

  /** What the public view would show: active, not excluded. */
  publicRows(provider: ProviderName): MemoryRow[] {
    return [...this.rows.values()].filter(
      (r) => r.provider === provider && r.active && r.exclusion === null,
    );
  }

  lastSuccess(provider: ProviderName): RunRecord | undefined {
    return [...this.runs]
      .reverse()
      .find(
        (r) =>
          r.provider === provider &&
          (r.status === "success" || r.status === "success_with_warnings"),
      );
  }
}
