/**
 * Display-layer mapping: absolute local paths → logical dataset names.
 * Open-source builds must not ship production absolute paths; any leftover
 * `/root/...` tokens are rewritten to basename logical labels only.
 */

/** Absolute path token under /root/ (Unix). Generic redaction — no production path catalog. */
const ROOT_ABS_PATH = /\/root\/(?:[^\s,;，。；：]+)/g;

function basenameLogical(absPath: string): string {
  const trimmed = absPath.replace(/\/+$/, "");
  const base = trimmed.split("/").pop() || "file";
  const stem = base.replace(/\.(csv\.gz|jsonl?|csv|json|gz)$/i, "");
  return `dataset:local_file.${stem}`;
}

/**
 * Replace absolute /root/... paths in free text with logical dataset labels.
 * Non-path text is unchanged. Empty / null → empty string.
 */
export function toLogicalDatasetText(raw: string | null | undefined): string {
  if (raw == null || raw === "") return "";
  return raw.replace(ROOT_ABS_PATH, (match) => basenameLogical(match));
}

/** True when the string still contains a displayable absolute /root path. */
export function containsAbsoluteRootPath(text: string | null | undefined): boolean {
  if (!text) return false;
  return /\/root\//.test(text);
}

export const LOGICAL_DATASET_CATALOG = {
  factor_queue: "dataset:factor_queue",
  daily_basic: "dataset:factor_queue.daily_basic",
  stock_st: "dataset:factor_queue.stock_st",
} as const;
