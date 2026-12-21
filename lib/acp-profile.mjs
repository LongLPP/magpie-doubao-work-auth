/**
 * 每个 cliUid 一套隔离数据根（H1 · 环境隔离，probe/PROBE.md 第 0 节实测）。
 *
 * 为什么是这四个变量：只有 USERPROFILE 决定 CLI 的数据根
 * （<USERPROFILE>\AppData\Local\doubao_cli\）；单独改 LOCALAPPDATA / HOME 无效。
 * HOME、LOCALAPPDATA、APPDATA 一并指进假 profile，是把遥测 SDK 也关进隔离区，
 * 免得它继续写真实用户目录。
 *
 * 另一个实测硬约束：<root>\AppData\Local 必须预先建好，CLI 不会替你建中间层，
 * 缺了直接 exit 1「无法创建应用数据目录」。所以 ensureProfile 先建目录，再谈 spawn。
 */
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { cacheRoot } from './paths.mjs'

/** CLI 在假 profile 里的数据目录名（与真实 %LOCALAPPDATA%\doubao_cli 同构）。 */
const CLI_DATA_DIR = 'doubao_cli'
const CLI_LOGIN_DIR = 'doubao-cli-pc-login'

/** cliUid 会直接当目录名拼进路径，来自 auth.key 这种外部输入：非法字符一律拒绝，防目录穿越。 */
function assertCliUid(cliUid) {
  // 规则与 cli-vault 的 assertUid 一致：只允许字母数字下划线连字符，两边认的是同一批 uid，
  // 顺带挡住路径分隔符、..、盘符和 Windows 保留的尾部点。
  if (typeof cliUid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(cliUid)) {
    throw new Error(`cliUid 不合法：${JSON.stringify(String(cliUid).slice(0, 60))}（只能是字母、数字、下划线、连字符组成的单层目录名）`)
  }
  return cliUid
}

/**
 * 隔离数据根：%LOCALAPPDATA%\magpie-doubao-work-auth\cli-envs\<cliUid>\
 *
 * 为什么不另写一份根目录推导：复用 cacheRoot()，跟插件其它缓存同源；
 * 测试用 DOUBAO_WORK_CACHE 指到临时目录，不碰真实用户目录。
 */
export function profileRootFor(cliUid) {
  assertCliUid(cliUid)
  return join(cacheRoot(), 'cli-envs', cliUid)
}

/** 隔离根下 CLI 实际读写的登录目录（<uid>\ 与 account 指针都在这里）。 */
export function cliLoginDirFor(cliUid) {
  return join(profileRootFor(cliUid), 'AppData', 'Local', CLI_DATA_DIR, CLI_LOGIN_DIR)
}

/**
 * 给 AcpClient 的 env 覆盖项（照 probe 实测映射原样给）。
 * 返回值里的路径都在隔离根内部，不含任何真实用户目录。
 */
export function envForProfile(cliUid) {
  const root = profileRootFor(cliUid)
  return {
    USERPROFILE: root,
    HOME: root,
    LOCALAPPDATA: join(root, 'AppData', 'Local'),
    APPDATA: join(root, 'AppData', 'Roaming'),
  }
}

/**
 * 准备隔离 profile：建目录；隔离根里还没有该账号的登录数据时，再从 cli-vault 恢复一份。
 *
 * 为什么已经存在就不再恢复：运行中的 CLI 会刷新 session/凭据，vault 里那份可能更旧；
 * 每次 getAcpClient 都覆盖会把刚刷新的登录态打回去，反而把账号弄掉线。
 *
 * @returns {Promise<{ root: string, env: Record<string, string>, restored: boolean }>}
 */
export async function ensureProfile(cliUid, { fromVault = true } = {}) {
  const root = profileRootFor(cliUid)
  const env = envForProfile(cliUid)
  // 必须先于 spawn：CLI 只认已经存在的 AppData\Local（Roaming 一起建，挡遥测）。
  await mkdir(join(root, 'AppData', 'Local'), { recursive: true })
  await mkdir(join(root, 'AppData', 'Roaming'), { recursive: true })

  const restored = fromVault ? await restoreFromVault(cliUid) : false
  return { root, env, restored }
}

/** 从 cli-vault 把 <uid>\ 恢复到隔离根。返回是否真的恢复了（没有库/库里没有/本地已有都算没恢复）。 */
async function restoreFromVault(cliUid) {
  const loginDir = cliLoginDirFor(cliUid)
  // 本地已有登录数据：以本地为准，别用旧备份覆盖。
  if (existsSync(join(loginDir, cliUid))) return false

  let vault
  try {
    vault = await import('./cli-vault.mjs')
  } catch (error) {
    // cli-vault 与 acp-profile 同包发布；只有单独拷这个文件出来跑时才可能缺，
    // 此时没有可恢复的来源，按「库里没有」处理，目录照常可用。
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error?.message).includes('cli-vault.mjs')) return false
    throw error
  }
  if (typeof vault.exportCliAccount !== 'function') return false

  // cli-vault 的 toDir 约定是「CLI 登录根」（<toDir>\<uid>\...），不是 profile 根；
  // 它恢复完后会自己原子写 <toDir>\account 指针，这里不用再补。
  try {
    await vault.exportCliAccount(cliUid, { toDir: loginDir })
  } catch (error) {
    // 库里没有这个 uid（比如账号是在隔离根里新登录的）不算失败，目录照常可用。
    // 其它错误（目录不可写、解密失败）照常往上抛，别把真问题吞掉。
    if (error?.code === 'CLI_VAULT_NOT_FOUND') return false
    throw error
  }
  return true
}
