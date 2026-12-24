/**
 * 豆包 CLI 的检测 / 安装（可选组件，只影响 `acp-` 开头的模型）。
 *
 * 装的是官方 npm 包 @bytedance/doubao-cli：它的 postinstall（scripts/install.cjs）
 * 从豆包 CDN 下签名包、校验 sha256，解到 %LOCALAPPDATA%\doubao_cli\app\ ——
 * 和 lib/acp.mjs 的 findCli() 找的是同一个位置，所以装完不用重启插件。
 *
 * 有两个坑（#42 里那位都撞上了）：
 *   - 新版 npm 默认不跑依赖的安装脚本（npm 警告 "install scripts not yet
 *     covered by allowScripts"），包下下来了但运行时没下，CLI 跑不起来。所以
 *     第一次装完还找不到 doubao 时，带上 `--allow-scripts=@bytedance/doubao-cli`
 *     再装一次。
 *   - 官方安装脚本要系统自带 tar.exe / curl；没有的话只能手动装。
 *
 * 安装是后台跑的（一次一两分钟，超过 magpie 登录步骤那一分钟的时限），
 * 所以状态存在模块里的 job 上，由 `installState()` 给上层看。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { cliAvailable } from './acp.mjs'

export const CLI_PACKAGE = '@bytedance/doubao-cli'
/** 安装说明 / npm 页面（手动装的时候给用户看） */
export const CLI_DOC_URL = 'https://www.npmjs.com/package/@bytedance/doubao-cli'
/** 手动安装的命令（失败时告诉用户） */
export const MANUAL_COMMAND = `npm i -g ${CLI_PACKAGE}`

/** 一次 npm 安装最多等多久 */
const INSTALL_TIMEOUT_MS = 15 * 60_000

/** 找 npm：PATH 里按平台找。DOUBAO_CLI_NPM 可指定（测试或自定义安装位置）。 */
export function findNpm() {
  if (process.env.DOUBAO_CLI_NPM) return process.env.DOUBAO_CLI_NPM
  const pathVar = process.env.PATH ?? process.env.Path ?? ''
  if (!pathVar) return undefined
  const sep = process.platform === 'win32' ? ';' : ':'
  const names = process.platform === 'win32' ? ['npm.cmd', 'npm.exe'] : ['npm']
  for (const raw of pathVar.split(sep)) {
    const dir = raw.trim().replace(/^"|"$/g, '')
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

/** 跑一条 npm 命令，拿它最后那截输出（装失败时给用户看的）。 */
function runNpm(npm, args, { signal, timeoutMs = INSTALL_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let output = ''
    let done = false
    const finish = (result) => { if (!done) { done = true; resolve(result) } }
    let child
    try {
      child = spawn(npm, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        // Windows 上 npm.cmd 是批处理，得走 shell 才起得来
        shell: process.platform === 'win32',
        windowsHide: true,
      })
    } catch (error) {
      return finish({ code: -1, output: String(error?.message || error) })
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已经退了 */ }
      finish({ code: -1, output: `${output}\n（安装超时）`.trim() })
    }, timeoutMs)
    timer.unref?.()
    const collect = (chunk) => { output = (output + chunk).slice(-8000) }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    if (signal) {
      if (signal.aborted) { try { child.kill() } catch { /* 忽略 */ } finish({ code: -1, output }) }
      else signal.addEventListener('abort', () => {
        try { child.kill() } catch { /* 忽略 */ }
        finish({ code: -1, output: `${output}\n（已取消）`.trim() })
      }, { once: true })
    }
    child.once('error', (error) => { clearTimeout(timer); finish({ code: -1, output: `${output}\n${error?.message || error}`.trim() }) })
    child.once('close', (code) => { clearTimeout(timer); finish({ code: code ?? -1, output }) })
  })
}

/**
 * 安装豆包 CLI（npm 官方包）。
 *
 * 返回 { ok, reason?, output }：
 *   ok=true              —— 装好了（findCli 能找到 doubao）
 *   reason='no-npm'      —— 本机没有 npm
 *   reason='failed'      —— npm 跑了但还是没找到 doubao（把最后的输出带上）
 */
export async function installDoubaoCli({
  installed = cliAvailable,
  run = runNpm,
  npm = findNpm(),
  timeoutMs = INSTALL_TIMEOUT_MS,
  signal,
} = {}) {
  if (!npm) return { ok: false, reason: 'no-npm', output: '' }
  const baseArgs = ['install', '-g', CLI_PACKAGE, '--no-fund', '--no-audit']
  const first = await run(npm, baseArgs, { signal, timeoutMs })
  if (installed()) return { ok: true, output: first.output }
  // npm 拦了依赖的安装脚本（新版默认不跑）：带 --allow-scripts 再装一次
  const second = await run(npm, ['install', '-g', `--allow-scripts=${CLI_PACKAGE}`, CLI_PACKAGE, '--no-fund', '--no-audit'], { signal, timeoutMs })
  if (installed()) return { ok: true, output: second.output }
  return { ok: false, reason: 'failed', output: (second.output || first.output || '').trim().slice(-600) }
}

/** 后台安装的状态（一次只跑一个） */
let job = null

/** 给上层看的状态：null / { state:'running'|'ok'|'failed', startedAt, finishedAt?, error? } */
export function installState() {
  return job ? { ...job } : null
}

/** 在后台开始安装（已经装过/正在装就不重来）。返回当前状态快照。 */
export function startBackgroundInstall(options = {}) {
  if (job?.state === 'running') return { ...job }
  job = { state: 'running', startedAt: Date.now() }
  const current = job
  installDoubaoCli(options).then((result) => {
    if (result.ok) Object.assign(current, { state: 'ok', finishedAt: Date.now() })
    else Object.assign(current, {
      state: 'failed',
      finishedAt: Date.now(),
      error: result.reason === 'no-npm' ? '没有找到 npm' : 'npm 装完了但还是找不到 doubao',
      output: result.output,
    })
  }).catch((error) => {
    Object.assign(current, { state: 'failed', finishedAt: Date.now(), error: String(error?.message || error) })
  })
  return { ...job }
}

/** 测试用：清掉后台安装状态 */
export function resetInstallState() {
  job = null
}

/** 用系统默认浏览器打开一个网址（跳转安装说明用）。 */
function defaultOpen(url) {
  return new Promise((resolve) => {
    const platform = process.platform
    const [cmd, args] = platform === 'win32'
      ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
      : platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true })
      child.once('error', () => resolve(false))
      child.once('spawn', () => { child.unref(); resolve(true) })
    } catch {
      resolve(false)
    }
  })
}

let opener = defaultOpen

/** 打开网址（测试里可以把 opener 换掉，不真的弹浏览器） */
export function openUrl(url) {
  return opener(url)
}

export const _internal = {
  setOpener(fn) { opener = fn || defaultOpen },
}
