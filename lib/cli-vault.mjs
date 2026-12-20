/**
 * CLI 凭据库：保管本机豆包 CLI 的登录态。
 *
 * 为什么要有这一层：CLI 的登录态天然按 <uid>/ 分目录存放（session、db_storage.json、
 * local_storage.json、generation），顶层 account 只是指向其中一个；而 doubao logout
 * 可能顺手删掉账号目录。要让多个账号并存，就把每个 <uid>/ 整份备份进插件自己的库，
 * 需要时再恢复到目标数据根。
 *
 * 明文凭据只在内存里经过：落盘的 payload.bin 沿用 vault.mjs 的加密方案
 * （Windows DPAPI，其它平台 AES-256-GCM）。旁边的 meta.json 只有文件名、大小、
 * sha256 这类元数据，不含任何凭据内容。
 *
 * 路径全部可注入：CLI 数据目录读 DOUBAO_CLI_LOGIN_DIR，库目录读
 * DOUBAO_CLI_VAULT_DIR。测试只指临时目录，绝不碰真实 CLI 数据目录。
 */
import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { unprotect } from './dpapi.mjs'
import { _internal as vaultInternal } from './vault.mjs'

/** CLI 的 uid 就是目录名：只能是单层安全名字，挡掉 ../、盘符、分隔符。 */
const UID_RE = /^[A-Za-z0-9_-]+$/

/** 库内的内部目录/临时目录都以 . 开头，UID_RE 天然把它们挡在账号之外。 */
const SNAPSHOT_DIR = '.snapshots'

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

function assertUid(uid) {
  if (typeof uid !== 'string' || !UID_RE.test(uid)) {
    throw new Error(`uid 不合法："${String(uid).slice(0, 60)}"（只能是字母、数字、下划线、连字符组成的单层目录名）`)
  }
  return uid
}

/** 库里没有该账号时统一的失败形状：B 的 ensureProfile 靠 code 区分「本来就没备份」与真实拷贝失败。 */
function vaultMissingError(uid) {
  const error = new Error(`CLI 凭据库里没有账号 ${uid} 的备份。`)
  error.code = 'CLI_VAULT_NOT_FOUND'
  return error
}

function requireLoginDir() {
  const dir = cliLoginDir()
  if (!dir) throw new Error('无法确定豆包 CLI 的登录目录，请设置 DOUBAO_CLI_LOGIN_DIR 后重试。')
  return dir
}

/** 目标根下的相对路径只允许普通文件名与子目录，解包时不能借 ../ 写到根外。 */
function safeRel(rel) {
  if (typeof rel !== 'string' || rel === '' || rel.includes('\0') || isAbsolute(rel)) {
    throw new Error(`凭据库记录里的相对路径不合法：${String(rel).slice(0, 80)}`)
  }
  const parts = rel.split(/[\\/]+/)
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.includes(':'))) {
    throw new Error(`凭据库记录里的相对路径不合法：${String(rel).slice(0, 80)}`)
  }
  return parts.join('/')
}

/** 读 JSON 时容忍 BOM：Windows 上的文件偶尔带。 */
function parseJson(text) {
  return JSON.parse(String(text).replace(/^\uFEFF/, ''))
}

/** 遍历目录：只收普通文件与目录，符号链接不跟随（避免把目录外的文件卷进备份）。 */
async function walkTree(root) {
  const files = []
  const dirs = []
  async function visit(abs, rel) {
    const entries = await readdir(abs, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const childAbs = join(abs, entry.name)
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        dirs.push(childRel)
        await visit(childAbs, childRel)
      } else if (entry.isFile()) {
        const info = await stat(childAbs)
        files.push({ rel: childRel, abs: childAbs, size: info.size })
      }
    }
  }
  await visit(root, '')
  return { files, dirs }
}

/** 同目录临时文件 + rename：reader 只会看到旧文件或新文件，不会看到写了一半的。 */
async function atomicWrite(file, data, mode = 0o600) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomBytes(6).toString('hex')}.part`
  try {
    await writeFile(temp, data, { mode, flag: 'wx' })
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

// ── 路径 ────────────────────────────────────────────────────────────────

/**
 * 本机 CLI 的登录数据目录。
 * @returns {string|undefined} 默认 %LOCALAPPDATA%\doubao_cli\doubao-cli-pc-login（Windows）；
 *   可用 DOUBAO_CLI_LOGIN_DIR 覆盖；无法推导时返回 undefined。
 */
export function cliLoginDir() {
  if (process.env.DOUBAO_CLI_LOGIN_DIR) return process.env.DOUBAO_CLI_LOGIN_DIR
  const home = homedir()
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || (home ? join(home, 'AppData', 'Local') : '')
    return local ? join(local, 'doubao_cli', 'doubao-cli-pc-login') : undefined
  }
  // macOS / Linux 的 CLI 登录目录布局没有实测过，沿用 findCli() 同一套数据根推导（未验证）。
  if (process.platform === 'darwin') {
    return home ? join(home, 'Library', 'Application Support', 'doubao_cli', 'doubao-cli-pc-login') : undefined
  }
  const data = process.env.XDG_DATA_HOME || (home ? join(home, '.local', 'share') : '')
  return data ? join(data, 'doubao_cli', 'doubao-cli-pc-login') : undefined
}

/**
 * 插件自己的 CLI 凭据库根目录（与网页保管库 vault.mjs 分开，互不影响）。
 * @returns {string} 默认 ~/.config/magpie-doubao-work-auth/cli-vault；可用 DOUBAO_CLI_VAULT_DIR 覆盖。
 */
export function cliVaultDir() {
  if (process.env.DOUBAO_CLI_VAULT_DIR) return process.env.DOUBAO_CLI_VAULT_DIR
  const root = process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'magpie-doubao-work-auth')
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie-doubao-work-auth')
  return join(root, 'cli-vault')
}

function entryDir(uid) {
  return join(cliVaultDir(), uid)
}

// ── 加解密：复用 lib/vault.mjs 的方案，不改它 ────────────────────────────

async function sealPayload(plain) {
  // vault.mjs 的 protect：Windows 走 DPAPI，其它平台走本地 key + AES-256-GCM。
  return vaultInternal.protect(plain)
}

async function openPayload(raw, uid) {
  try {
    if (process.platform === 'win32') return await unprotect(raw)
    const plain = await vaultInternal.unseal(raw)
    if (!plain) throw new Error('不是本插件认可的密文格式')
    return plain
  } catch (cause) {
    // 底层报错是「Unsupported state or unable to authenticate data」这类，用户看不懂，换成可读的。
    throw new Error(
      `解不开 CLI 凭据库里账号 ${uid} 的备份：${cause?.message || cause}。` +
      `常见原因：换了机器或用户（Windows 的 DPAPI 绑当前用户）、vault.key 丢失或被改动、payload.bin 损坏。`,
    )
  }
}

// ── 索引：给外部看的清单，目录才是事实来源 ───────────────────────────────

function indexPath() {
  return join(cliVaultDir(), 'index.json')
}

async function readIndex() {
  try {
    const raw = parseJson(await readFile(indexPath(), 'utf8'))
    if (!raw || typeof raw !== 'object') return { version: 1, activeUid: null, accounts: [] }
    return {
      version: 1,
      activeUid: typeof raw.activeUid === 'string' ? raw.activeUid : null,
      accounts: Array.isArray(raw.accounts)
        ? raw.accounts
          .filter((a) => a && typeof a.uid === 'string')
          .map((a) => ({ uid: a.uid, addedAt: typeof a.addedAt === 'number' ? a.addedAt : null, source: a.source ?? 'cli' }))
        : [],
    }
  } catch {
    // 索引坏了不影响库里的备份，按空索引重建即可。
    return { version: 1, activeUid: null, accounts: [] }
  }
}

async function writeIndex(index) {
  await atomicWrite(indexPath(), JSON.stringify({ version: 1, activeUid: index.activeUid ?? null, accounts: index.accounts ?? [] }, null, 2) + '\n')
}

// ── 扫描系统 CLI 目录 ────────────────────────────────────────────────────

/**
 * 扫描本机 CLI 登录目录（只读，不读 session/device 内容，不打印）。
 * @returns {Promise<{activeUid: string|null, accounts: Array<{uid: string, hasSession: boolean, generationState: string|null, bytes: number}>}>}
 *   目录不存在时返回空结果；accounts 按 uid 升序。
 */
export async function scanCliAccounts() {
  const dir = requireLoginDir()
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return { activeUid: null, accounts: [] }
    throw new Error(`读取豆包 CLI 登录目录失败：${dir}（${error?.message || error}）`)
  }

  let activeUid = null
  try {
    const account = parseJson(await readFile(join(dir, 'account'), 'utf8'))
    if (typeof account?.user_id === 'string' && UID_RE.test(account.user_id)) activeUid = account.user_id
  } catch { /* 没有 account 或读不懂：当作当前没有活跃账号 */ }

  const accounts = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !UID_RE.test(entry.name)) continue
    const uidDir = join(dir, entry.name)

    // session 只 stat 看大小，绝不读内容。
    let hasSession = false
    try {
      const info = await stat(join(uidDir, 'session'))
      hasSession = info.isFile() && info.size > 0
    } catch { /* 没有 session 文件 */ }

    // generation 里只有 state 对外有用，token 不往外带。
    let generationState = null
    try {
      const generation = parseJson(await readFile(join(uidDir, 'generation'), 'utf8'))
      if (typeof generation?.state === 'string') generationState = generation.state
    } catch { /* 没有或损坏就报 null */ }

    let bytes = 0
    try {
      const tree = await walkTree(uidDir)
      for (const file of tree.files) bytes += file.size
    } catch { /* 目录在扫描途中消失：按 0 字节列出，不中断其它账号 */ }

    accounts.push({ uid: entry.name, hasSession, generationState, bytes })
  }
  accounts.sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0))
  return { activeUid, accounts }
}

// ── 导入 / 导出 ──────────────────────────────────────────────────────────

/**
 * 把系统 CLI 登录目录里的 <uid>/ 备份进凭据库。不复制 device；默认不覆盖已有条目。
 * @param {string} uid
 * @param {{force?: boolean}} [options] force=true 时覆盖库里同名条目
 * @returns {Promise<{uid: string}>}
 */
export async function importCliAccount(uid, { force = false } = {}) {
  const id = assertUid(uid)
  const loginDir = requireLoginDir()
  const source = join(loginDir, id)
  let info
  try {
    info = await stat(source)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`CLI 数据目录里没有账号 ${id} 的目录：${source}`)
    throw new Error(`读取 CLI 账号目录失败：${source}（${error?.message || error}）`)
  }
  if (!info.isDirectory()) throw new Error(`CLI 账号路径不是目录：${source}`)

  const target = entryDir(id)
  let exists = false
  try { await stat(target); exists = true } catch { /* 库里还没有 */ }
  if (exists && !force) {
    throw new Error(`CLI 凭据库里已经有账号 ${id}；如需覆盖请传入 { force: true }。`)
  }

  // 整份读进内存再加密。device 是设备标识，FACTS §3：勿打印、勿入库。
  const tree = await walkTree(source)
  const files = []
  const payloadFiles = []
  for (const file of tree.files) {
    if (file.rel === 'device') continue
    const data = await readFile(file.abs)
    files.push({ rel: file.rel, size: data.length, sha256: sha256Hex(data) })
    payloadFiles.push({ rel: file.rel, data: data.toString('base64') })
  }
  const addedAt = Date.now()
  const meta = { version: 1, uid: id, addedAt, source: 'cli', files, dirs: tree.dirs }
  const plain = Buffer.from(JSON.stringify({ version: 1, files: payloadFiles, dirs: tree.dirs }), 'utf8')
  let sealed
  try {
    sealed = await sealPayload(plain)
  } catch (cause) {
    throw new Error(`加密账号 ${id} 的 CLI 凭据失败：${cause?.message || cause}`)
  }

  // 先写到库根下的临时目录，再整目录 rename 到位：中途失败不会留下半个条目。
  const vaultDir = cliVaultDir()
  await mkdir(vaultDir, { recursive: true, mode: 0o700 })
  const tempDir = join(vaultDir, `.tmp-${id}-${randomBytes(6).toString('hex')}`)
  await mkdir(tempDir, { mode: 0o700 })
  let backup = null
  try {
    await writeFile(join(tempDir, 'payload.bin'), sealed, { mode: 0o600, flag: 'wx' })
    await writeFile(join(tempDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    if (exists) {
      // Windows 不能把目录 rename 到已存在目录上：旧条目先挪开，新的到位后再删；失败就挪回去。
      backup = join(vaultDir, `.old-${id}-${randomBytes(6).toString('hex')}`)
      await rename(target, backup)
    }
    try {
      await rename(tempDir, target)
    } catch (error) {
      if (backup) await rename(backup, target).catch(() => {})
      throw error
    }
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    throw new Error(`写入 CLI 凭据库失败（账号 ${id}）：${error?.message || error}`)
  }
  if (backup) await rm(backup, { recursive: true, force: true }).catch(() => {})

  const index = await readIndex()
  index.accounts = index.accounts.filter((a) => a.uid !== id)
  index.accounts.push({ uid: id, addedAt, source: 'cli' })
  index.accounts.sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0))
  await writeIndex(index)
  return { uid: id }
}

/**
 * 把凭据库里的 <uid>/ 恢复到指定 CLI 登录根下的 <toDir>/<uid>/（覆盖同名文件，空目录也保留）。
 * @param {string} uid
 * @param {{toDir: string}} options toDir 为目标 CLI 登录根，例如 <profile>\AppData\Local\doubao_cli\doubao-cli-pc-login
 * @returns {Promise<{uid: string, dir: string, files: number}>} 恢复到的目录与文件数
 */
export async function exportCliAccount(uid, { toDir } = {}) {
  const id = assertUid(uid)
  if (typeof toDir !== 'string' || toDir === '') {
    throw new Error('exportCliAccount 需要 toDir：目标 CLI 登录根目录（<profile>\\AppData\\Local\\doubao_cli\\doubao-cli-pc-login）。')
  }
  const dir = entryDir(id)
  let meta
  let sealed
  try {
    meta = parseJson(await readFile(join(dir, 'meta.json'), 'utf8'))
    sealed = await readFile(join(dir, 'payload.bin'))
  } catch (error) {
    if (error?.code === 'ENOENT') throw vaultMissingError(id)
    throw new Error(`读取 CLI 凭据库条目 ${id} 失败：${error?.message || error}`)
  }
  if (meta?.uid !== id || !Array.isArray(meta.files)) {
    throw new Error(`CLI 凭据库条目 ${id} 的元数据损坏，无法导出。`)
  }

  const plain = await openPayload(sealed, id)
  let payload
  try {
    payload = parseJson(plain.toString('utf8'))
  } catch {
    throw new Error(`CLI 凭据库条目 ${id} 的备份内容不是合法 JSON，文件可能损坏。`)
  }
  if (!Array.isArray(payload?.files) || !Array.isArray(payload?.dirs)) {
    throw new Error(`CLI 凭据库条目 ${id} 的备份缺文件清单，文件可能损坏。`)
  }

  // 先整份校验再落盘：发现损坏时不在目标目录留下半套文件。
  const expected = new Map(meta.files.map((f) => [f.rel, f]))
  const pending = []
  for (const item of payload.files) {
    const rel = safeRel(item?.rel)
    const want = expected.get(rel)
    if (!want) throw new Error(`CLI 凭据库条目 ${id} 的备份里有清单外的文件 ${rel}，拒绝恢复。`)
    const data = Buffer.from(String(item.data ?? ''), 'base64')
    if (data.length !== want.size || sha256Hex(data) !== want.sha256) {
      throw new Error(`CLI 凭据库条目 ${id} 的文件 ${rel} 校验失败，备份可能损坏。`)
    }
    pending.push({ rel, data })
  }
  if (pending.length !== meta.files.length) {
    throw new Error(`CLI 凭据库条目 ${id} 的文件数与清单不一致，备份可能损坏。`)
  }

  const destRoot = join(resolve(toDir), id)
  await mkdir(destRoot, { recursive: true, mode: 0o700 })
  for (const rawRel of payload.dirs) {
    await mkdir(join(destRoot, ...safeRel(rawRel).split('/')), { recursive: true, mode: 0o700 })
  }
  for (const file of pending) {
    await atomicWrite(join(destRoot, ...file.rel.split('/')), file.data, 0o600)
  }
  // 只恢复 <uid>/ 不够：CLI 靠登录根下的 account 指针才知道该用哪个账号。
  // 指针最后写，保证它出现时文件已经齐了；H1 每个隔离根只服务一个 uid，覆盖是预期行为。
  const accountFile = join(resolve(toDir), 'account')
  await atomicWrite(accountFile, JSON.stringify({ format: 1, user_id: id }), 0o600)
  return { uid: id, dir: destRoot, files: pending.length }
}

// ── 活跃账号指针（H2 用；H1 下可选）──────────────────────────────────────

/**
 * 原子写 CLI 登录目录下的 account 文件：{"format":1,"user_id":uid}。
 * 要求该 uid 的目录在登录目录里已存在，避免把指针指到不存在的账号上。
 * @param {string} uid
 * @returns {Promise<{uid: string, file: string}>}
 */
export async function setActiveCliAccount(uid) {
  const id = assertUid(uid)
  const dir = requireLoginDir()
  const accountDir = join(dir, id)
  let info
  try {
    info = await stat(accountDir)
  } catch {
    throw new Error(`CLI 数据目录里没有账号 ${id} 的目录：${accountDir}。请先在该目录下登录，或从凭据库恢复后再切换。`)
  }
  if (!info.isDirectory()) throw new Error(`CLI 账号路径不是目录：${accountDir}`)

  const file = join(dir, 'account')
  try {
    await atomicWrite(file, JSON.stringify({ format: 1, user_id: id }), 0o600)
  } catch (error) {
    throw new Error(`写入 CLI 活跃账号失败：${file}（${error?.message || error}）`)
  }
  // 索引里的 activeUid 跟着指针走：外部只读 index.json 也能知道当前指向谁。
  try {
    const index = await readIndex()
    index.activeUid = id
    await writeIndex(index)
  } catch { /* 索引只是旁路记录，写不进去不影响指针已切换的事实 */ }
  return { uid: id, file }
}

// ── 库管理 ───────────────────────────────────────────────────────────────

/**
 * 列出凭据库里的账号。以磁盘上的条目目录为准，不依赖索引。
 * @returns {Promise<Array<{uid: string, addedAt: number|null}>>}
 */
export async function listVaultCliAccounts() {
  const dir = cliVaultDir()
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw new Error(`读取 CLI 凭据库失败：${dir}（${error?.message || error}）`)
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !UID_RE.test(entry.name)) continue
    try {
      const meta = parseJson(await readFile(join(dir, entry.name, 'meta.json'), 'utf8'))
      if (meta?.uid !== entry.name) continue
      out.push({ uid: meta.uid, addedAt: typeof meta.addedAt === 'number' ? meta.addedAt : null })
    } catch { /* 残缺条目不当成可用账号列出 */ }
  }
  out.sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0))
  return out
}

/**
 * 删除库里的一个账号备份。只动 cli-vault 内的条目，绝不碰系统 CLI 数据目录。
 * @param {string} uid
 * @returns {Promise<boolean>} 条目存在并已删除返回 true，本来就没有返回 false
 */
export async function removeVaultCliAccount(uid) {
  const id = assertUid(uid)
  let removed = false
  try {
    await rm(entryDir(id), { recursive: true, force: false })
    removed = true
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`删除 CLI 凭据库条目 ${id} 失败：${error?.message || error}`)
  }
  const index = await readIndex()
  const before = index.accounts.length
  index.accounts = index.accounts.filter((a) => a.uid !== id)
  if (index.activeUid === id) index.activeUid = null
  if (removed || before !== index.accounts.length) await writeIndex(index)
  return removed
}

// ── 整目录快照 ───────────────────────────────────────────────────────────

function manifestDigest(files) {
  // 清单聚合哈希：按 rel 排序后对 "sha256  rel\n" 再哈希一次，整棵树一个值就能比。
  const lines = [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)).map((f) => `${f.sha256}  ${f.rel}\n`).join('')
  return sha256Hex(Buffer.from(lines, 'utf8'))
}

/**
 * 把整个 CLI 登录目录（含 account、device、所有 <uid>/）逐文件加密后保存到 .snapshots 下。
 * 只读源目录；返回值只含路径、大小、哈希，不含任何文件内容。
 * @param {{tag?: string}} [options] tag 会清洗后拼进快照目录名
 * @returns {Promise<{dir: string, files: Array<{rel: string, size: number, sha256: string}>, sha256: string}>}
 */
export async function snapshotCliLoginDir({ tag } = {}) {
  const source = requireLoginDir()
  let info
  try {
    info = await stat(source)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`找不到豆包 CLI 登录目录：${source}`)
    throw new Error(`读取豆包 CLI 登录目录失败：${source}（${error?.message || error}）`)
  }
  if (!info.isDirectory()) throw new Error(`CLI 登录路径不是目录：${source}`)

  const base = join(cliVaultDir(), SNAPSHOT_DIR)
  await mkdir(base, { recursive: true, mode: 0o700 })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  let suffix = ''
  if (tag !== undefined && tag !== null && String(tag).trim() !== '') {
    const clean = String(tag).trim().replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 40)
    if (clean) suffix = `-${clean}`
  }
  let dest
  // 同一秒内多次快照会撞名：mkdir 不带 recursive 抢独占，撞了加随机后缀。
  for (let attempt = 0; attempt < 16 && !dest; attempt++) {
    const name = `login-${stamp}${suffix}${attempt === 0 ? '' : `-${randomBytes(2).toString('hex')}`}`
    const candidate = join(base, name)
    try {
      await mkdir(candidate, { mode: 0o700 })
      dest = candidate
    } catch (error) {
      if (error?.code !== 'EEXIST') throw new Error(`创建快照目录失败：${candidate}（${error?.message || error}）`)
    }
  }
  if (!dest) throw new Error(`无法在 ${base} 下创建快照目录：同名目录过多。`)

  try {
    const tree = await walkTree(source)
    for (const rel of tree.dirs) await mkdir(join(dest, ...rel.split('/')), { recursive: true, mode: 0o700 })
    const files = []
    for (const file of tree.files) {
      const out = join(dest, ...file.rel.split('/')) + '.enc'
      await mkdir(dirname(out), { recursive: true, mode: 0o700 })
      const data = await readFile(file.abs)
      await writeFile(out, await sealPayload(data), { mode: 0o600 })
      try { await chmod(out, 0o600) } catch { /* Windows 上无所谓 */ }
      // 清单记录源文件摘要，不把凭据内容写入返回值或日志。
      files.push({ rel: file.rel, size: data.length, sha256: sha256Hex(data) })
    }
    files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    return { dir: dest, files, sha256: manifestDigest(files) }
  } catch (error) {
    await rm(dest, { recursive: true, force: true }).catch(() => {})
    throw new Error(`备份 CLI 登录目录失败：${error?.message || error}`)
  }
}
