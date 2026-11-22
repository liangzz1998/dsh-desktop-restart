# dsh-desktop-restart

让 Agent 自己重启 DeepSeek Harness 桌面端，并给托盘右键菜单加一项「重启 DeepSeek Harness」。

## 现状（2026-11-15 安装）

- 插件：已装进 `desktop` profile（`package.json` 的 `dsh.profile.bundles` + `link:` 依赖，junction 指向本目录）
- 补丁：`D:\DSH\resources\app.asar` 已打（只改 `lib/main.js`，追加写入，不动其它文件）
- **生效条件**：重启一次 DSH。当前进程仍跑着旧的 `main.js`，所以托盘项要重启后才出现

## 两条重启通道

| 通道 | 触发条件 | 做法 |
| --- | --- | --- |
| 优雅 | 收到主进程的 `desktop-restart-capable` 握手 | Host → 主进程 `desktop-restart` → 延迟 `app.relaunch()` + 退出 |
| 兜底 | 没有握手（DSH 更新覆盖了补丁） | 用 WMI `Win32_Process.Create` 在 DSH 进程树外拉起 `tools/restart-helper.ps1`，延迟结束桌面壳进程，等它退出后用同一个 exe 重新拉起 |

兜底通道为什么走 WMI：直接 `spawn` 出来的助手是 Host 的子进程，壳被杀时会被进程树一起带走——实测就死在 `Stop-Process` 之后、还没走到重新启动那一步（日志里只有 `Stop-Process ok`）。WMI 创建的进程父级是 `WmiPrvSE.exe`，不在 DSH 树里，壳死了它还能接着干活。

两条都走 Host 自己的关闭流程（MCP、Blender server 等子进程会一起收），不是整机强杀。

## 文件

- `lib/index.js` — Host 插件，注册 `restart_dsh` 工具
- `tools/patch-desktop-asar.mjs` — 补丁工具：`apply` / `status` / `revert`
- `tools/restart-helper.ps1` — 兜底重启助手
- `打补丁.cmd` / `检查补丁.cmd` / `还原补丁.cmd` — 双击版（找不到 node 时读 `NODE` 环境变量）

## 补丁做了什么

只改 `app.asar` 里的 `lib/main.js`，共 5 处：

1. 托盘菜单：打开 / **重启 DeepSeek Harness** / 退出
2. `restartDesktopApplication()`：`app.relaunch()` + 免确认退出
3. Host 事件校验器接受 `desktop-restart`
4. Host 发来 `desktop-restart` 时执行上面的重启（可带延迟）
5. Host ready 后给 Host 发 `desktop-restart-capable` 握手

实现方式：新的 `main.js` 追加到 asar 末尾（4 字节对齐），只就地改头部 JSON 里那一条记录的 `size` / `offset` / `integrity` 哈希 —— 新旧值位数相同，头部长度不变，所以其它文件一个字节都没动，不需要重打包、也不碰 `app.asar.unpacked` 里的原生模块。

## 已验证版本

| DSH 版本 | 补丁锚点 | 结果 |
| --- | --- | --- |
| 0.2.2-rc.3 | 命中 | 首次上线 |
| 0.2.2-rc.5 | 命中 | 升级覆盖后重打，恢复优雅通道 |

补丁靠 `main.js` 里的五段文本定位；命中就能打，不命中会拒绝执行（不写坏文件）。新版本升级后建议先跑一次 `检查补丁.cmd`。

## DSH 升级之后（每次升级必做）

升级会整包替换 `app.asar`：托盘项消失，`restart_dsh` 自动退回兜底通道（`dryRun:true` 会明确告诉你补丁不在）。

恢复：

```
双击 打补丁.cmd
或  node tools/patch-desktop-asar.mjs apply
```

打完 `status` 应显示 `补丁状态 : 已打`，然后重启一次 DSH 才会生效（当前进程跑的还是旧的 `main.js`）。

脚本是幂等的：已经打过会直接跳过。

## 还原

```
双击 还原补丁.cmd
或  node tools/patch-desktop-asar.mjs revert
```

还原后重启 DSH 即回到官方原样（文件长度也会截回去）。

## 限制

- 重启会打断当前这一轮对话（会话记录保留，重开后还在）
- 只处理桌面端；`dsh web` 形态下工具会报错说明
- 补丁依赖当前版本的 `main.js` 文本；DSH 大版本改了这几段代码时，`apply` 会因为找不到锚点而拒绝执行（不会写坏文件）
