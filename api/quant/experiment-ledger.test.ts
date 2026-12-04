import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXPERIMENT_LEDGER_DOES_NOT_TOUCH_OFFICIAL,
  ExperimentLedger,
  hashExperimentInputs,
} from "./experiment-ledger";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function tempLedger(): ExperimentLedger {
  const dir = mkdtempSync(join(tmpdir(), "exp-ledger-"));
  dirs.push(dir);
  return new ExperimentLedger(join(dir, "ledger.jsonl"));
}

const baseInput = {
  hypothesis: "N2 开关对 B0 净收益无显著影响",
  author: "researcher",
  strategy_family: "b0",
  code_commit: "0874c11",
  dependency_lock_hash: "lock-abc",
  dsl_hash: "dsl-1",
  data_snapshot_id: "snap-2026-12-02",
  factor_version: "1.4.0",
  cost_version: "default-slip-tiers",
  random_seed: 42,
  split_scheme: "holdout-none",
  purge_embargo: "none",
  predetermined_thresholds: "sharpe>0",
  baseline_version: "b0-1.4.0",
  search_space: "n2=on|off",
};

describe("experiment ledger (append-only §9.1)", () => {
  it("is research-only and never claims to touch official", () => {
    expect(EXPERIMENT_LEDGER_DOES_NOT_TOUCH_OFFICIAL).toBe(true);
    const ledger = tempLedger();
    expect(ledger.assertResearchOnly().ok).toBe(true);
  });

  it("appends records and keeps failed experiments for trial totals", () => {
    const ledger = tempLedger();
    const ok = ledger.append({ ...baseInput, status: "succeeded", ended_at: "2026-12-04T03:00:00Z" });
    const fail = ledger.append({
      ...baseInput,
      hypothesis: "另一假设",
      dsl_hash: "dsl-2",
      status: "failed",
      error_type: "DATA_GAP",
      ended_at: "2026-12-04T04:00:00Z",
    });
    expect(ok.does_not_touch_official).toBe(true);
    expect(fail.status).toBe("failed");
    expect(ledger.listFailed()).toHaveLength(1);
    expect(ledger.listFailed()[0]!.error_type).toBe("DATA_GAP");
    expect(ledger.stats().total).toBe(2);
    expect(ledger.stats().failed).toBe(1);
    expect(ledger.stats().trialAttemptsCounted).toBe(2);
  });

  it("dedups identical inputs by content hash but still counts repeat attempts", () => {
    const ledger = tempLedger();
    const a = ledger.append({ ...baseInput, status: "failed", error_type: "TIMEOUT" });
    const b = ledger.append({ ...baseInput, status: "failed", error_type: "TIMEOUT" });
    const c = ledger.append({ ...baseInput, status: "succeeded" });
    expect(a.input_content_hash).toBe(b.input_content_hash);
    expect(b.input_content_hash).toBe(c.input_content_hash);
    expect(a.trial_attempt).toBe(1);
    expect(b.trial_attempt).toBe(2);
    expect(c.trial_attempt).toBe(3);
    expect(ledger.countAttempts(a.input_content_hash)).toBe(3);
    expect(ledger.stats().uniqueInputHashes).toBe(1);
    expect(ledger.stats().total).toBe(3);
  });

  it("hash is stable across key order", () => {
    const h1 = hashExperimentInputs({
      code_commit: "a", dependency_lock_hash: null, dsl_hash: "x", data_snapshot_id: null,
      factor_version: "1", cost_version: "c", random_seed: 1, strategy_family: "b0",
      split_scheme: null, purge_embargo: null, predetermined_thresholds: null,
      baseline_version: null, search_space: null,
    });
    const h2 = hashExperimentInputs({
      strategy_family: "b0", random_seed: 1, cost_version: "c", factor_version: "1",
      data_snapshot_id: null, dsl_hash: "x", dependency_lock_hash: null, code_commit: "a",
      search_space: null, baseline_version: null, predetermined_thresholds: null,
      purge_embargo: null, split_scheme: null,
    });
    expect(h1).toBe(h2);
  });

  it("persists as JSONL append-only (no overwrite of prior lines)", () => {
    const ledger = tempLedger();
    ledger.append({ ...baseInput, status: "queued" });
    ledger.append({ ...baseInput, dsl_hash: "other", status: "running" });
    const raw = readFileSync(ledger.path, "utf8").trim().split("\n");
    expect(raw).toHaveLength(2);
    expect(JSON.parse(raw[0]!).status).toBe("queued");
    expect(JSON.parse(raw[1]!).status).toBe("running");
  });

  it("stores forward/approval fields without promoting official", () => {
    const ledger = tempLedger();
    const row = ledger.append({
      ...baseInput,
      status: "rejected",
      shadow_from: "2026-11-01",
      shadow_to: "2026-12-01",
      approver: "reviewer",
      reject_reason: "样本外未过线",
    });
    expect(row.status).toBe("rejected");
    expect(row.reject_reason).toBe("样本外未过线");
    expect(row.does_not_touch_official).toBe(true);
    // No method exists to set activeStrategy — research-only contract.
    expect(typeof (ledger as unknown as { setActiveStrategy?: unknown }).setActiveStrategy).toBe("undefined");
  });
});
