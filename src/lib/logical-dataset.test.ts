import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LOGICAL_DATASET_CATALOG,
  containsAbsoluteRootPath,
  toLogicalDatasetText,
} from "./logical-dataset";

const repoRoot = join(fileURLToPath(import.meta.url), "../../..");

describe("toLogicalDatasetText", () => {
  it("maps synthetic /root files to basename logical names", () => {
    expect(toLogicalDatasetText("/root/example-queue")).toBe("dataset:local_file.example-queue");
    expect(
      toLogicalDatasetText("样本 /root/example/data/sample_basic.csv.gz，仅测试。"),
    ).toBe("样本 dataset:local_file.sample_basic，仅测试。");
  });

  it("maps unknown /root files without leaking the directory tree", () => {
    const out = toLogicalDatasetText("导出 /root/example-export.csv.gz 仅机上可读");
    expect(out).toBe("导出 dataset:local_file.example-export 仅机上可读");
    expect(containsAbsoluteRootPath(out)).toBe(false);
  });

  it("leaves non-path text alone", () => {
    const s = "12-02 同日对照 20 只，见 items/01-vol-ratio/volume-ratio-20-compare.csv。";
    expect(toLogicalDatasetText(s)).toBe(s);
  });

  it("exposes catalog logical names for UI copy", () => {
    expect(LOGICAL_DATASET_CATALOG.factor_queue).toBe("dataset:factor_queue");
    expect(LOGICAL_DATASET_CATALOG.daily_basic).toBe("dataset:factor_queue.daily_basic");
  });
});

describe("open-source public ledger files", () => {
  it("ships logical dataset names instead of absolute server paths", () => {
    const queue = readFileSync(join(repoRoot, "public/factor-queue/queue.json"), "utf8");
    const ledger = readFileSync(join(repoRoot, "public/source-ledger.json"), "utf8");
    expect(containsAbsoluteRootPath(queue)).toBe(false);
    expect(containsAbsoluteRootPath(ledger)).toBe(false);
    expect(queue).toContain("dataset:factor_queue");
    expect(ledger).toContain("dataset:factor_queue.daily_basic");
  });
});
