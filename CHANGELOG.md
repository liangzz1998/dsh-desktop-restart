# CHANGELOG

## 0.1.3 — 2026-12-15

- **自动重打补丁**：桌面 Host 加载插件时先跑一次 `patch-desktop-asar.mjs status`，发现 `app.asar` 补丁不在就自动 `apply` 一次（每个 Host 进程只试一次，HMR 重载不重复）。
- 只改磁盘上的 `app.asar`；当前进程仍是旧壳，需要下一次重启才生效。锚点随 DSH 版本变化时 `apply` 会失败，日志会写明原因，不会改坏文件。
- **验证**：DSH 0.3.0-rc.2 升级后重打，`main.js` 1,050,174 → 1,050,998 字节，`node --check` 通过，重启后握手「已收到（DSH 0.3.0-rc.2）」。

## 0.1.2 — 2026-12-14

- **适配 DSH 0.3.0-rc.1**：`ready` 分支改成 `readyCookie().then(...)`，原来那条锚点失效（`apply` 报「找不到锚点」）。新增 `EDITS_030` 锚点集合，脚本按源码里有没有 `readyCookie()` 自动选择；`apply / status / revert`、备份文件和握手逻辑都不变。
- **验证**：0.3.0-rc.1 上 `apply` 成功（`main.js` 1,042,548 → 1,043,372 字节），抽出来的新文件 `node --check` 通过；重启后 `restart_dsh` 干跑显示「主进程补丁握手：已收到（DSH 0.3.0-rc.1）」，托盘「重启 DeepSeek Harness」恢复。

## 0.1.1 — 2026-11-22

- **验证**：DSH 升级到 **0.2.2-rc.5** 后，升级包把 `app.asar` 整包替换，补丁失效（托盘项消失，`restart_dsh` 退回兜底通道）。重跑一次 `打补丁.cmd` 即恢复，`status` 显示「已打」，重启后握手重新出现。
- **文档**：README 新增「已验证版本」与「升级后必做」两节，写清 `apply / status / revert` 的预期输出，避免升级后又以为插件坏了。
- **无代码变更**：补丁锚点在 rc.5 仍然命中，脚本不用改。

## 0.1.0 — 2026-11-15

- 首个版本：`restart_dsh` 工具（优雅 `app.relaunch` / 兜底 WMI 助手）、托盘「重启 DeepSeek Harness」补丁、`apply / status / revert` 三件套、中文双击脚本。
