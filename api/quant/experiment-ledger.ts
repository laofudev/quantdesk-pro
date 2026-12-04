/**
 * Minimal append-only experiment ledger (report §9.1).
 *
 * - Append only: never overwrite or delete prior trials.
 * - Same reproducible inputs share a content hash; each append still increments trial_attempt.
 * - Failed experiments remain queryable for total-trial statistics.
 * - Does not touch official / activeStrategy / config_history / promotion.
 *
 * Persistence: JSONL file under public/experiment-ledger/ (repo file, no DB migration).
 */

import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const EXPERIMENT_LEDGER_DOES_NOT_TOUCH_OFFICIAL = true as const;

export type ExperimentStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "shadow"
  | "approved"
  | "rejected"
  | "cancelled";

/** Reproducible inputs used for content-hash dedup (not for deleting duplicates). */
export interface ExperimentInputs {
  code_commit: string | null;
  dependency_lock_hash: string | null;
  dsl_hash: string | null;
  data_snapshot_id: string | null;
  factor_version: string | null;
  cost_version: string | null;
  random_seed: number | null;
  strategy_family: string;
  split_scheme: string | null;
  purge_embargo: string | null;
  predetermined_thresholds: string | null;
  baseline_version: string | null;
  search_space: string | null;
}

export interface ExperimentRecord extends ExperimentInputs {
  experiment_id: string;
  parent_id: string | null;
  hypothesis: string;
  author: string;
  input_content_hash: string;
  queued_at: string | null;
  started_at: string | null;
  ended_at: string | null;
  error_type: string | null;
  status: ExperimentStatus;
  trades_ref: string | null;
  daily_nav_ref: string | null;
  log_ref: string | null;
  /** Attempt index for this input_content_hash (1-based). Duplicate inputs still count. */
  trial_attempt: number;
  /** How many prior+current rows share this input hash after this append. */
  input_attempt_total: number;
  shadow_from: string | null;
  shadow_to: string | null;
  approver: string | null;
  reject_reason: string | null;
  appended_at: string;
  /** Hard marker: ledger never mutates official strategy. */
  does_not_touch_official: true;
}

export type ExperimentAppendInput = {
  parent_id?: string | null;
  hypothesis: string;
  author: string;
  strategy_family: string;
  code_commit?: string | null;
  dependency_lock_hash?: string | null;
  dsl_hash?: string | null;
  data_snapshot_id?: string | null;
  factor_version?: string | null;
  cost_version?: string | null;
  random_seed?: number | null;
  split_scheme?: string | null;
  purge_embargo?: string | null;
  predetermined_thresholds?: string | null;
  baseline_version?: string | null;
  search_space?: string | null;
  queued_at?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  error_type?: string | null;
  status: ExperimentStatus;
  trades_ref?: string | null;
  daily_nav_ref?: string | null;
  log_ref?: string | null;
  shadow_from?: string | null;
  shadow_to?: string | null;
  approver?: string | null;
  reject_reason?: string | null;
  experiment_id?: string;
  appended_at?: string;
};

export interface ExperimentLedgerStats {
  total: number;
  byStatus: Record<string, number>;
  failed: number;
  uniqueInputHashes: number;
  /** Sum of attempts across hashes (= total rows). */
  trialAttemptsCounted: number;
}

const repoPublicDefault = join(dirname(fileURLToPath(import.meta.url)), "../../public/experiment-ledger/ledger.jsonl");

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function hashExperimentInputs(inputs: ExperimentInputs): string {
  return createHash("sha256").update(stableStringify(inputs)).digest("hex");
}

function toInputs(row: ExperimentAppendInput): ExperimentInputs {
  return {
    code_commit: row.code_commit ?? null,
    dependency_lock_hash: row.dependency_lock_hash ?? null,
    dsl_hash: row.dsl_hash ?? null,
    data_snapshot_id: row.data_snapshot_id ?? null,
    factor_version: row.factor_version ?? null,
    cost_version: row.cost_version ?? null,
    random_seed: row.random_seed ?? null,
    strategy_family: row.strategy_family,
    split_scheme: row.split_scheme ?? null,
    purge_embargo: row.purge_embargo ?? null,
    predetermined_thresholds: row.predetermined_thresholds ?? null,
    baseline_version: row.baseline_version ?? null,
    search_space: row.search_space ?? null,
  };
}

export class ExperimentLedger {
  readonly path: string;

  constructor(path: string = repoPublicDefault) {
    this.path = path;
  }

  /** Read all records (including failed). Never drops metadata used for trial totals. */
  list(filter?: { status?: ExperimentStatus; input_content_hash?: string; strategy_family?: string }): ExperimentRecord[] {
    const rows = this.readAll();
    return rows.filter((row) => {
      if (filter?.status && row.status !== filter.status) return false;
      if (filter?.input_content_hash && row.input_content_hash !== filter.input_content_hash) return false;
      if (filter?.strategy_family && row.strategy_family !== filter.strategy_family) return false;
      return true;
    });
  }

  listFailed(): ExperimentRecord[] {
    return this.list({ status: "failed" });
  }

  stats(): ExperimentLedgerStats {
    const rows = this.readAll();
    const byStatus: Record<string, number> = {};
    const hashes = new Set<string>();
    for (const row of rows) {
      byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
      hashes.add(row.input_content_hash);
    }
    return {
      total: rows.length,
      byStatus,
      failed: byStatus.failed ?? 0,
      uniqueInputHashes: hashes.size,
      trialAttemptsCounted: rows.length,
    };
  }

  /** Count how many appends share this input hash (including failed). */
  countAttempts(inputContentHash: string): number {
    return this.list({ input_content_hash: inputContentHash }).length;
  }

  /**
   * Append one experiment. Same inputs → same hash, trial_attempt bumps.
   * Does not mutate official strategy state.
   */
  append(input: ExperimentAppendInput): ExperimentRecord {
    if (!EXPERIMENT_LEDGER_DOES_NOT_TOUCH_OFFICIAL) {
      throw new Error("experiment ledger misconfigured: must not touch official");
    }
    const inputs = toInputs(input);
    const input_content_hash = hashExperimentInputs(inputs);
    const prior = this.countAttempts(input_content_hash);
    const trial_attempt = prior + 1;
    const record: ExperimentRecord = {
      experiment_id: input.experiment_id ?? `exp_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      parent_id: input.parent_id ?? null,
      hypothesis: input.hypothesis,
      author: input.author,
      ...inputs,
      input_content_hash,
      queued_at: input.queued_at ?? null,
      started_at: input.started_at ?? null,
      ended_at: input.ended_at ?? null,
      error_type: input.error_type ?? null,
      status: input.status,
      trades_ref: input.trades_ref ?? null,
      daily_nav_ref: input.daily_nav_ref ?? null,
      log_ref: input.log_ref ?? null,
      trial_attempt,
      input_attempt_total: trial_attempt,
      shadow_from: input.shadow_from ?? null,
      shadow_to: input.shadow_to ?? null,
      approver: input.approver ?? null,
      reject_reason: input.reject_reason ?? null,
      appended_at: input.appended_at ?? new Date().toISOString(),
      does_not_touch_official: true,
    };
    this.ensureParent();
    appendFileSync(this.path, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  }

  /** Guard: there is no API here to write activeStrategy / official / config_history. */
  assertResearchOnly(): { ok: true; note: string } {
    return {
      ok: true,
      note: "实验总账只追加研究元数据；不写 official、不改 activeStrategy、不写 config_history、不触发晋升。",
    };
  }

  private ensureParent(): void {
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    if (!existsSync(this.path)) writeFileSync(this.path, "", "utf8");
  }

  private readAll(): ExperimentRecord[] {
    if (!existsSync(this.path)) return [];
    const text = readFileSync(this.path, "utf8");
    if (!text.trim()) return [];
    const rows: ExperimentRecord[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      rows.push(JSON.parse(trimmed) as ExperimentRecord);
    }
    return rows;
  }
}

/** Default ledger rooted at public/experiment-ledger/ledger.jsonl */
export function defaultExperimentLedger(): ExperimentLedger {
  return new ExperimentLedger(repoPublicDefault);
}
