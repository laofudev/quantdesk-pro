# 实验总账（最小版 · 报告 9.1）

只追加、不覆盖。文件：`ledger.jsonl`（一行一条实验）。

- 相同可复现输入用 `input_content_hash` 去重识别，但每次尝试仍追加并增加 `trial_attempt`。
- 失败实验保留，供试验总次数统计。
- **不**改正式策略、`activeStrategy`、`config_history`；自动晋升保持关闭。
- 不在此目录提交生产回测导出。
