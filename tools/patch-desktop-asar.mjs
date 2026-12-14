#!/usr/bin/env node
/**
 * patch-desktop-asar.mjs — 给 DeepSeek Harness 桌面端 app.asar 打「重启」补丁。
 *
 * 改的只有 lib/main.js 一个文件，做法是不重打包：
 *   1. 把新的 main.js 追加到 app.asar 末尾（4 字节对齐）；
 *   2. 就地改头部 JSON 里 main.js 那条记录（size / offset / integrity 哈希），
 *      新旧值位数相同 → 头部 JSON 长度不变 → 其它文件一个字节都不用动。
 * 因此可逆、快，也不会碰预解包的 .node 原生模块。
 *
 * 用法：
 *   node patch-desktop-asar.mjs            # 打补丁（幂等：已打过就跳过）
 *   node patch-desktop-asar.mjs status     # 只看状态
 *   node patch-desktop-asar.mjs revert     # 还原
 *
 * 环境变量 DSH_ASAR 可覆盖 app.asar 路径。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

// 直接操作 .asar 这个文件本身，必须关掉 Electron 的 asar 拦截
process.noAsar = true

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ASAR = process.env.DSH_ASAR || 'D:\\DSH\\resources\\app.asar'
const BACKUP = path.join(HERE, '..', '.asar-patch-backup.json')
const MARKER = 'desktop-restart-capable'

/** 对 lib/main.js 的五处改动。anchor 必须唯一出现一次。 */
const EDITS = [
  [
    '\t\tcase "shutdown-complete": return true;',
    '\t\tcase "shutdown-complete": return true;\n\t\tcase "desktop-restart": return true;',
  ],
  [
    '\t\t\telse if (message.type === "shutdown-complete") if (this.stopping) this.shutdownCompleted = true;',
    '\t\t\telse if (message.type === "desktop-restart") restartDesktopApplication(message.delayMs);\n'
      + '\t\t\telse if (message.type === "shutdown-complete") if (this.stopping) this.shutdownCompleted = true;',
  ],
  [
    '\t\t\telse if (message.type === "ready") this.readyResolve({\n'
      + '\t\t\t\turl: message.url,\n'
      + '\t\t\t\tinjections: message.injections\n'
      + '\t\t\t});',
    '\t\t\telse if (message.type === "ready") {\n'
      + '\t\t\t\tthis.readyResolve({\n'
      + '\t\t\t\t\turl: message.url,\n'
      + '\t\t\t\t\tinjections: message.injections\n'
      + '\t\t\t\t});\n'
      + '\t\t\t\tchild.send({\n'
      + '\t\t\t\t\ttype: "desktop-restart-capable",\n'
      + '\t\t\t\t\tversion: app.getVersion()\n'
      + '\t\t\t\t}, () => {});\n'
      + '\t\t\t}',
  ],
  [
    'function quitWithoutConfirmation() {\n\tskipQuitConfirmation = true;\n\tapp.quit();\n}',
    'function quitWithoutConfirmation() {\n\tskipQuitConfirmation = true;\n\tapp.quit();\n}\n'
      + '/** Restart the whole application: the tray entry and Host-requested restarts share this path. */\n'
      + 'let desktopRestartRequested = false;\n'
      + 'function restartDesktopApplication(delayMs) {\n'
      + '\tif (desktopRestartRequested) return;\n'
      + '\tdesktopRestartRequested = true;\n'
      + '\tconst run = () => {\n'
      + '\t\tapp.relaunch();\n'
      + '\t\tquitWithoutConfirmation();\n'
      + '\t};\n'
      + '\tif (typeof delayMs === "number" && Number.isFinite(delayMs) && delayMs > 0) setTimeout(run, Math.min(delayMs, 6e4));\n'
      + '\telse run();\n'
      + '}',
  ],
  [
    '\t\t\t{ type: "separator" },\n'
      + '\t\t\t{\n'
      + '\t\t\t\tlabel: messages.quitApplication,\n'
      + '\t\t\t\tclick: () => {\n'
      + '\t\t\t\t\tthis.options.quit();\n'
      + '\t\t\t\t}\n'
      + '\t\t\t}',
    '\t\t\t{ type: "separator" },\n'
      + '\t\t\t{\n'
      + '\t\t\t\tlabel: `${messages.restartApplication} DeepSeek Harness`,\n'
      + '\t\t\t\tclick: () => {\n'
      + '\t\t\t\t\trestartDesktopApplication();\n'
      + '\t\t\t\t}\n'
      + '\t\t\t},\n'
      + '\t\t\t{\n'
      + '\t\t\t\tlabel: messages.quitApplication,\n'
      + '\t\t\t\tclick: () => {\n'
      + '\t\t\t\t\tthis.options.quit();\n'
      + '\t\t\t\t}\n'
      + '\t\t\t}',
  ],
]

/** DSH 0.3.0-rc.1 把 ready 分支改成 readyCookie().then(...)，ready 那条锚点随版本变化。 */
const EDITS_030 = EDITS.map((entry, index) => index !== 2 ? entry : [
  '\t\t\t\t\tinjections: message.injections,\n\t\t\t\t\tauthenticationCookie\n\t\t\t\t});',
  '\t\t\t\t\tinjections: message.injections,\n\t\t\t\t\tauthenticationCookie\n\t\t\t\t});\n'
    + '\t\t\t\tchild.send({\n'
    + '\t\t\t\t\ttype: "desktop-restart-capable",\n'
    + '\t\t\t\t\tversion: app.getVersion()\n'
    + '\t\t\t\t}, () => {});',
])

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

/** 从起点开始扫描，找到这个 JSON 对象的结束位置（跳过字符串与转义）。 */
function findJsonEnd(buf, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < buf.length; i++) {
    const c = buf[i]
    if (inString) {
      if (escaped) escaped = false
      else if (c === 0x5c) escaped = true
      else if (c === 0x22) inString = false
      continue
    }
    if (c === 0x22) inString = true
    else if (c === 0x7b) depth++
    else if (c === 0x7d && --depth === 0) return i + 1
  }
  return -1
}

/** 读 asar 头部：定位 JSON 起点、扫出 JSON 结束位置、解析。 */
function readHeader(fd) {
  const probe = Buffer.alloc(24 * 1024 * 1024)
  const read = fs.readSync(fd, probe, 0, probe.length, 0)
  const buf = probe.subarray(0, read)
  const jsonStart = buf.indexOf('{"files"')
  if (jsonStart < 0) throw new Error('找不到 asar 头部 JSON（不是标准 asar？）')
  const jsonEnd = findJsonEnd(buf, jsonStart)
  if (jsonEnd < 0) throw new Error('asar 头部 JSON 没有结束（文件可能损坏）')
  const jsonText = buf.subarray(jsonStart, jsonEnd).toString('utf8')
  let doc
  try {
    doc = JSON.parse(jsonText)
  } catch (error) {
    throw new Error(`asar 头部 JSON 解析失败：${error.message}`)
  }
  // asar 里记录的 offset 是相对「数据区起点」的，数据区 = 头部 JSON 之后按 4 字节对齐
  const dataStart = Math.ceil(jsonEnd / 4) * 4
  return { jsonStart, jsonText, doc, jsonEnd, dataStart }
}

function mainEntry(doc) {
  const entry = doc?.files?.lib?.files?.['main.js']
  if (!entry || typeof entry.offset !== 'string') throw new Error('头部里找不到 lib/main.js 记录')
  return entry
}

function readFileBytes(fd, entry, dataStart, buffer) {
  const out = buffer ?? Buffer.alloc(entry.size)
  const read = fs.readSync(fd, out, 0, entry.size, dataStart + Number(entry.offset))
  if (read !== entry.size) throw new Error(`读 lib/main.js 只读到 ${read}/${entry.size} 字节`)
  return out
}

function status() {
  const fd = fs.openSync(ASAR, 'r')
  try {
    const { doc, jsonText, dataStart } = readHeader(fd)
    const entry = mainEntry(doc)
    const bytes = readFileBytes(fd, entry, dataStart)
    const patched = bytes.includes(MARKER)
    console.log(`app.asar : ${ASAR}`)
    console.log(`main.js  : size=${entry.size} offset=${entry.offset}（相对数据区起点 ${dataStart}）`)
    console.log(`补丁状态 : ${patched ? '已打（托盘「重启」应可用）' : '未打'}`)
    console.log(`备份文件 : ${fs.existsSync(BACKUP) ? BACKUP : '（无）'}`)
    console.log(`sha256   : ${sha256(bytes)}`)
    console.log(`头部 JSON: ${jsonText.length} 字节，offset 位数 ${String(entry.offset).length}，size 位数 ${String(entry.size).length}${String(entry.size).length === 6 ? '' : '（异常）'}`)
    return patched
  } finally {
    fs.closeSync(fd)
  }
}

function apply() {
  const fd = fs.openSync(ASAR, 'r+')
  try {
    const { jsonStart, jsonText, doc, dataStart } = readHeader(fd)
    const entry = mainEntry(doc)
    const original = readFileBytes(fd, entry, dataStart)

    if (original.includes(MARKER)) {
      console.log('已经是打过补丁的状态，跳过。')
      return
    }

    let patched = original.toString('utf8')
    // 0.3.0-rc.1 之后的 ready 分支带 readyCookie()，换成对应的锚点集合
    const edits = patched.includes('readyCookie()') ? EDITS_030 : EDITS
    for (const [anchor, replacement] of edits) {
      const first = patched.indexOf(anchor)
      if (first < 0) throw new Error(`找不到锚点（DSH 版本可能变了）：${JSON.stringify(anchor.slice(0, 60))}...`)
      if (patched.indexOf(anchor, first + 1) >= 0) throw new Error(`锚点出现多次，拒绝打补丁：${JSON.stringify(anchor.slice(0, 60))}...`)
      patched = patched.slice(0, first) + replacement + patched.slice(first + anchor.length)
    }
    // 打完的文本按 LF 写回，和原文件一致
    const patchedBytes = Buffer.from(patched, 'utf8')

    const oldSize = entry.size
    const newSize = patchedBytes.length
    const oldOffset = String(entry.offset)
    const fileSize = fs.fstatSync(fd).size
    const newAbsolute = Math.ceil(fileSize / 4) * 4
    const newOffset = String(newAbsolute - dataStart)

    if (String(newSize).length !== String(oldSize).length) {
      throw new Error(`新 main.js 的字节数位数变了（${oldSize} → ${newSize}），头部 JSON 会变长，这个脚本不支持`)
    }
    if (newOffset.length !== oldOffset.length) {
      throw new Error(`新偏移位数变了（${oldOffset} → ${newOffset}），头部 JSON 会变长，这个脚本不支持`)
    }

    const blockSize = entry.integrity?.blockSize ?? 4194304
    const hash = sha256(patchedBytes)
    const newEntry = JSON.stringify({
      size: newSize,
      offset: String(newOffset),
      integrity: {
        algorithm: entry.integrity?.algorithm ?? 'SHA256',
        hash,
        blockSize,
        blocks: [hash],
      },
    })
    const oldEntry = JSON.stringify(entry)
    if (jsonText.split(oldEntry).length !== 2) {
      throw new Error('头部里 main.js 记录不是唯一的，拒绝打补丁')
    }
    if (newEntry.length !== oldEntry.length) {
      throw new Error(`头部记录长度变了（${oldEntry.length} → ${newEntry.length}），这个脚本不支持`)
    }

    // 备份（足够还原：原记录 + 原文件长度）
    fs.writeFileSync(BACKUP, JSON.stringify({
      asar: ASAR,
      jsonStart,
      jsonLength: jsonText.length,
      originalFileSize: fileSize,
      oldEntry: JSON.parse(oldEntry),
      patchedAt: new Date().toISOString(),
      newEntry: JSON.parse(newEntry),
    }, null, 2), 'utf8')

    // 1) 先把新内容写到文件末尾
    fs.writeSync(fd, patchedBytes, 0, patchedBytes.length, newAbsolute)
    fs.ftruncateSync(fd, newAbsolute + patchedBytes.length)
    // 2) 再改头部记录（旧数据一个字节没动）
    const newJson = jsonText.slice(0, jsonText.indexOf(oldEntry)) + newEntry
      + jsonText.slice(jsonText.indexOf(oldEntry) + oldEntry.length)
    if (newJson.length !== jsonText.length) throw new Error('头部 JSON 长度变化，已中止（文件已被扩展，请跑 revert）')
    fs.writeSync(fd, Buffer.from(newJson, 'utf8'), 0, newJson.length, jsonStart)

    console.log('补丁已写入：')
    console.log(`  main.js  ${oldSize} → ${newSize} 字节`)
    console.log(`  offset   ${oldOffset} → ${newOffset}`)
    console.log(`  sha256   ${hash}`)
    console.log(`  备份     ${BACKUP}`)
    console.log('再跑一次 status 可以复核。')
  } finally {
    fs.closeSync(fd)
  }
}

function revert() {
  if (!fs.existsSync(BACKUP)) throw new Error(`没有备份文件：${BACKUP}`)
  const backup = JSON.parse(fs.readFileSync(BACKUP, 'utf8'))
  const fd = fs.openSync(ASAR, 'r+')
  try {
    const { jsonStart, jsonText, doc } = readHeader(fd)
    const entry = mainEntry(doc)
    const currentEntry = JSON.stringify(entry)
    const oldEntry = JSON.stringify(backup.oldEntry)
    const at = jsonText.indexOf(currentEntry)
    if (at < 0) throw new Error('头部里找不到当前的 main.js 记录，可能已被 DSH 更新覆盖；无需还原')
    if (currentEntry.length !== oldEntry.length) throw new Error('新旧记录长度不同，无法等长还原')
    const newJson = jsonText.slice(0, at) + oldEntry + jsonText.slice(at + currentEntry.length)
    fs.writeSync(fd, Buffer.from(newJson, 'utf8'), 0, newJson.length, jsonStart)
    fs.ftruncateSync(fd, backup.originalFileSize)
    console.log(`已还原：${ASAR}，文件长度回到 ${backup.originalFileSize} 字节`)
  } finally {
    fs.closeSync(fd)
  }
}

const command = (process.argv[2] || 'apply').toLowerCase()
if (command === 'status') status()
else if (command === 'apply') apply()
else if (command === 'revert') revert()
else {
  console.error('用法：node patch-desktop-asar.mjs [apply|status|revert]')
  process.exitCode = 2
}
