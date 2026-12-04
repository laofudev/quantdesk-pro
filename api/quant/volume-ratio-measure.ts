/** Side-by-side volume-ratio measurement. Missing inputs stay the literal 找不到. Does not change trackVolumeRatio. */

export type VolumeRatioCell = number | "找不到";

export interface VolumeRatioMeasureRow {
  code: string;
  name: string;
  /** Alpha-X `volume_ratio` from the 2026-12-02 tape. */
  fixture: number;
  /** Vendor `auction_volume_ratio`, when a stored row exists. */
  vendor: number | null;
  /** Tushare `stk_auction.volume_ratio` before the ×2.4 convention. */
  tushareRaw: number | null;
  /** `volumeRatioFromBars` when both auction volume and a 5-day mean exist. */
  fromBars: number | null;
  /** The volRatio B0 would rank with. Same gap as the other columns when the tape is not on this machine. */
  b0VolRatio: number | null;
}

export function volumeRatioCell(value: number | null | undefined): VolumeRatioCell {
  return value == null || !Number.isFinite(value) ? "找不到" : value;
}

export function volumeRatioTable(rows: VolumeRatioMeasureRow[]): string {
  const lines = [
    "| 代码 | 名称 | Alpha-X volume_ratio | 供应商 auction_volume_ratio | Tushare 原值（未×2.4） | 日线补算 | B0 volRatio |",
    "|---|---|---:|---:|---:|---:|---:|",
  ];
  for (const row of rows) {
    const cell = (value: number | null) => {
      const shown = volumeRatioCell(value);
      return shown === "找不到" ? "找不到" : shown.toFixed(4);
    };
    lines.push(`| ${row.code} | ${row.name} | ${row.fixture.toFixed(5)} | ${cell(row.vendor)} | ${cell(row.tushareRaw)} | ${cell(row.fromBars)} | ${cell(row.b0VolRatio)} |`);
  }
  return lines.join("\n");
}
