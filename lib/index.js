/**
 * dsh-desktop-restart — 让 Agent 自己重启 DeepSeek Harness 桌面端。
 *
 * 两条通道，优先优雅的那条：
 *   1. 主进程补丁（tools/patch-desktop-asar.mjs）在 Host ready 后会发一条
 *      `desktop-restart-capable` 握手；收到就说明跑的是打过补丁的壳，
 *      于是 process.send({ type: 'desktop-restart' }) 交给主进程
 *      `app.relaunch()` + 退出，Host、MCP、Blender server 都会被正常收尾。
 *   2. 没有握手（DSH 刚自动更新、补丁被覆盖）时走兜底：拉一个脱离的
 *      PowerShell 助手，延迟结束桌面壳进程，等它退出后再用同一个 exe 重新启动。
 *      Host 会因为 IPC 断开而优雅收尾，所以只是壳进程被结束，不是整机强杀。
 *
 * `restart_dsh({ dryRun: true })` 只报告能力，不动任何进程，用来事后确认补丁还在。
 *
 * @module dsh-desktop-restart
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-desktop-restart'

/** 需要 DSH 的工具注册表。 */
export const inject = ['tools']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HELPER = path.join(HERE, '..', 'tools', 'restart-helper.ps1')
const PATCH_SCRIPT = path.join(HERE, '..', 'tools', 'patch-desktop-asar.mjs')

/** 能力握手挂在 globalThis 上：插件被 HMR 重载时不需要重等一次握手。 */
const CAPABLE = Symbol.for('dsh.desktop-restart.capable')

/** 每个 Host 进程只自动重打一次（HMR 重载也不重复跑）。 */
const REPATCH_TRIED = Symbol.for('dsh.desktop-restart.repatch-tried')

/** 当前进程是否已经收到主进程的补丁握手。 */
function capability() {
  const value = globalThis[CAPABLE]
  return value && typeof value === 'object' ? value : undefined
}

/** 工具的统一文本输出。 */
const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
}

/**
 * 兜底通道：让助手在 DSH 进程树之外启动。
 *
 * 直接 spawn 出来的助手是 Host 的子进程，壳被杀时它会跟着一起死——实测就死在
 * Stop-Process 之后、还没走到「重新启动」。所以改走 WMI 的 Win32_Process.Create：
 * 新建进程的父进程是 WmiPrvSE.exe，不在 DSH 的进程树里，壳死了它照样能接着干。
 * @returns 调用结果；非 0 表示 WMI 不可用，调用方退回普通 spawn。
 */
async function spawnFallbackRestarter({ shellPid, exePath, delayMs, timeoutMs = 15000 }) {
  const quote = (value) => `"${String(value).replace(/"/g, '\\"')}"`
  const commandLine = [
    'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden',
    '-File', quote(HELPER),
    '-MainPid', String(shellPid),
    '-ExePath', quote(exePath),
    '-DelayMs', String(delayMs),
  ].join(' ')
  const invoker = [
    `$cmd = '${commandLine.replace(/'/g, "''")}'`,
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }',
    "Write-Output ('ReturnValue=' + $r.ReturnValue)",
    'if ($r.ReturnValue -ne 0) { exit 1 }',
  ].join('; ')
  const encoded = Buffer.from(invoker, 'utf16le').toString('base64')
  const child = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-WindowStyle', 'Hidden', '-EncodedCommand', encoded,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })

  let output = ''
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (chunk) => { output += chunk })
  child.stderr?.on('data', (chunk) => { output += chunk })

  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      resolve(-1)
    }, timeoutMs)
    child.once('error', () => { clearTimeout(timer); resolve(-2) })
    child.once('close', (exitCode) => { clearTimeout(timer); resolve(exitCode ?? -1) })
  })
  return { code, output: output.trim() }
}

/** 桌面端识别：Host 由 Electron 以 Node 模式 fork，带 IPC 通道。 */
function isDesktopHost() {
  return typeof process.send === 'function' && typeof process.ppid === 'number' && process.ppid > 0
}

/** 跑一次 tools/patch-desktop-asar.mjs（status / apply），返回退出码和输出。 */
function runPatchScript(command, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(process.execPath, [PATCH_SCRIPT, command], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      resolve({ code: -1, output: String(error?.message ?? error) })
      return
    }
    let output = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { output += chunk })
    child.stderr?.on('data', (chunk) => { output += chunk })
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } ; resolve({ code: -2, output }) }, timeoutMs)
    child.once('error', (error) => { clearTimeout(timer); resolve({ code: -3, output: `${output}${error?.message ?? error}` }) })
    child.once('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, output }) })
  })
}

/**
 * DSH 更新会整包替换 app.asar，托盘「重启」补丁会丢。
 * 桌面 Host 加载本插件时先看补丁还在不在；不在就自动重打一次。
 * 只改磁盘上的 app.asar，当前进程仍是旧壳，要等下一次重启才生效。
 */
async function ensureTrayPatch(ctx) {
  if (!isDesktopHost() || globalThis[REPATCH_TRIED]) return
  globalThis[REPATCH_TRIED] = true
  try {
    const status = await runPatchScript('status')
    if (status.code === 0 && status.output.includes('补丁状态 : 已打')) return
    const applied = await runPatchScript('apply')
    if (applied.code === 0) {
      ctx.logger.info('[dsh-desktop-restart] app.asar 补丁不在（DSH 更新会覆盖），已自动重打；重启 DSH 后托盘「重启」项和优雅重启通道生效。')
    } else {
      ctx.logger.warn(`[dsh-desktop-restart] 自动重打托盘补丁失败（锚点可能随 DSH 版本变了）: ${String(applied.output).trim().split('\n').slice(-2).join(' ')}`)
    }
  } catch (error) {
    ctx.logger.warn(`[dsh-desktop-restart] 自动检查/重打托盘补丁出错: ${error?.message ?? error}`)
  }
}

export function apply(ctx) {
  const onMessage = (message) => {
    if (!message || typeof message !== 'object' || message.type !== 'desktop-restart-capable') return
    globalThis[CAPABLE] = {
      version: typeof message.version === 'string' ? message.version : '',
      at: Date.now(),
    }
  }
  process.on('message', onMessage)
  ctx.effect(() => () => {
    process.removeListener('message', onMessage)
  })
  void ensureTrayPatch(ctx)

  ctx.tools.register({
    name: 'restart_dsh',
    description: [
      '重启整个 DeepSeek Harness 桌面应用（界面 + Host），用来让插件、配置或宿主代码的改动生效。',
      '重启会打断当前这一轮对话：会话记录会保留，重开后这个会话还在，但本轮后续输出会中断。',
      '先确认没有别的 Agent 正在跑长任务。dryRun=true 只检查重启能力（补丁是否还在、走哪条通道），不会真的重启。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        dryRun: {
          type: 'boolean',
          description: '只检查重启能力，不执行重启（默认 false）',
        },
        delayMs: {
          type: 'number',
          description: '延迟多少毫秒后重启，给工具结果留出时间（默认 1200，最大 60000）',
        },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const dryRun = args?.dryRun === true
      const requested = Number(args?.delayMs)
      const delayMs = Number.isFinite(requested) && requested >= 0 ? Math.min(requested, 60000) : 1200

      const cap = capability()
      const shellPid = process.ppid
      const exePath = process.execPath
      const desktop = isDesktopHost()

      if (dryRun) {
        return [
          `桌面壳进程 PID：${desktop ? shellPid : '（不是桌面 Host）'}`,
          `可执行文件：${desktop ? exePath : '未知'}`,
          cap
            ? `主进程补丁握手：已收到（DSH ${cap.version || '版本未知'}），走优雅重启`
            : `主进程补丁握手：未收到（补丁未生效或已被 DSH 更新覆盖），只能走兜底重启`,
          `重启通道：${cap ? '优雅（app.relaunch）' : desktop ? '兜底（结束壳进程后重新拉起）' : '不可用'}`,
          `补丁脚本：${PATCH_SCRIPT}`,
        ].join('\n')
      }

      if (cap && desktop) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('主进程没有确认重启请求（IPC 回调超时）')), 5000)
          try {
            process.send({ type: 'desktop-restart', delayMs }, (error) => {
              clearTimeout(timer)
              if (error) reject(error)
              else resolve()
            })
          } catch (error) {
            clearTimeout(timer)
            reject(error)
          }
        })
        return [
          `已请求重启：约 ${(delayMs / 1000).toFixed(1)} 秒后 DeepSeek Harness 会关闭并重新打开。`,
          '本轮后续输出会中断；重开应用后，这个会话还在。',
        ].join('\n')
      }

      if (!desktop) {
        throw new Error('当前不是 DeepSeek Harness 桌面进程（看起来是 dsh web），没有可重启的桌面壳；请手动重启该进程')
      }

      const wmi = await spawnFallbackRestarter({ shellPid, exePath, delayMs })
      if (wmi.code === 0) {
        return [
          `已安排重启（兜底模式）：约 ${(delayMs / 1000).toFixed(1)} 秒后结束桌面壳进程并重新启动。`,
          '提示：主进程补丁好像不在（DSH 更新会覆盖 app.asar），托盘里的「重启」项可能也没了。',
          `需要恢复时运行：node "${PATCH_SCRIPT}"`,
        ].join('\n')
      }

      // WMI 不可用时的最后手段：直接 spawn（可能随壳一起被杀，聊胜于无）
      spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-WindowStyle', 'Hidden',
        '-File', HELPER,
        '-MainPid', String(shellPid),
        '-ExePath', exePath,
        '-DelayMs', String(delayMs),
      ], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
      return [
        `已安排重启（兜底 + 降级模式）：约 ${(delayMs / 1000).toFixed(1)} 秒后尝试重启。`,
        `WMI 调用失败（code=${wmi.code}）：${wmi.output.slice(0, 300) || '无输出'}`,
        '这条降级路径的助手可能随壳一起被杀，如果没自动回来请手动重开一次。',
      ].join('\n')
    },
  })
}

export default { name, inject, apply }
