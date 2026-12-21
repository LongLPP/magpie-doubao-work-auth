import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

// 所有数据都落在临时目录：CLI 数据根、凭据库、非 Windows 分支的 vault.key 全部注入。
const sandbox = await mkdtemp(join(tmpdir(), 'cli-vault-test-'))
process.env.DOUBAO_CLI_LOGIN_DIR = join(sandbox, 'unset-login')
process.env.DOUBAO_CLI_VAULT_DIR = join(sandbox, 'unset-vault')
process.env.DOUBAO_WORK_VAULT = join(sandbox, 'work-vault')
const cv = await import('../lib/cli-vault.mjs')

const UID_A = '1000000000000001'
const UID_B = '2000000000000002'
const sha = (buf) => createHash('sha256').update(buf).digest('hex')

/** 每个用例一套独立的假目录，互不串味。 */
async function fresh(name) {
  const base = await mkdtemp(join(sandbox, `${name}-`))
  const login = join(base, 'login')
  const vault = join(base, 'vault')
  process.env.DOUBAO_CLI_LOGIN_DIR = login
  process.env.DOUBAO_CLI_VAULT_DIR = vault
  process.env.DOUBAO_WORK_VAULT = join(base, 'work-vault')
  return { base, login, vault }
}

/** 造一个假 uid 目录：假字节，不含任何真实凭据。 */
async function makeAccount(login, uid, { state = 'active', session = `FAKE-SESSION-${uid}-DO-NOT-PRINT` } = {}) {
  const dir = join(login, uid)
  await mkdir(join(dir, 'local-tools', 'artifacts', 'kept-empty'), { recursive: true })
  const parts = {
    session: Buffer.from(session),
    'db_storage.json': Buffer.from(JSON.stringify({ uid, fake: `db-${uid}` })),
    'local_storage.json': Buffer.from('{"theme":"dark"}'),
    generation: Buffer.from(JSON.stringify({ format: 1, generation: `GEN-TOKEN-${uid}`, state })),
  }
  for (const [rel, data] of Object.entries(parts)) await writeFile(join(dir, rel), data)
  return parts
}

/** 造登录根：device、顶层 generation、可选 account 指针。 */
async function makeLogin(login, { activeUid = null } = {}) {
  await mkdir(login, { recursive: true })
  await writeFile(join(login, 'device'), Buffer.from('DCSW1-FAKE-DEVICE-BYTES'))
  await writeFile(join(login, 'generation'), JSON.stringify({ format: 1, generation: 'TOP-GEN-TOKEN', state: 'revoked' }))
  if (activeUid) await writeFile(join(login, 'account'), JSON.stringify({ format: 1, user_id: activeUid }))
}

/** 独立于被测模块的目录遍历：验证往返/备份时用的是自己的眼睛。 */
async function treeOf(root) {
  const files = new Map()
  const dirs = []
  async function visit(abs, rel) {
    for (const entry of await readdir(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        dirs.push(childRel)
        await visit(join(abs, entry.name), childRel)
      } else if (entry.isFile()) {
        files.set(childRel, await readFile(join(abs, entry.name)))
      }
    }
  }
  await visit(root, '')
  return { files, dirs: dirs.sort() }
}

/** 截住 stdout/stderr，确认函数不往控制台吐任何凭据内容。 */
async function quietly(fn) {
  const printed = []
  const origOut = process.stdout.write
  const origErr = process.stderr.write
  process.stdout.write = (chunk) => { printed.push(String(chunk)); return true }
  process.stderr.write = (chunk) => { printed.push(String(chunk)); return true }
  try {
    return { value: await fn(), printed: printed.join('') }
  } finally {
    process.stdout.write = origOut
    process.stderr.write = origErr
  }
}

test('cliLoginDir：DOUBAO_CLI_LOGIN_DIR 优先，未设置时按平台推导默认目录', () => {
  const prev = process.env.DOUBAO_CLI_LOGIN_DIR
  try {
    process.env.DOUBAO_CLI_LOGIN_DIR = join(sandbox, 'custom-login')
    assert.equal(cv.cliLoginDir(), join(sandbox, 'custom-login'))
    delete process.env.DOUBAO_CLI_LOGIN_DIR
    assert.match(cv.cliLoginDir(), /doubao_cli[\\/]doubao-cli-pc-login$/)
    process.env.DOUBAO_CLI_VAULT_DIR = join(sandbox, 'custom-vault')
    assert.equal(cv.cliVaultDir(), join(sandbox, 'custom-vault'))
  } finally {
    process.env.DOUBAO_CLI_LOGIN_DIR = prev
  }
})

test('scanCliAccounts：识别 activeUid、两个 uid 的会话/状态/字节数，只读且不泄露内容', async () => {
  const { login } = await fresh('scan')
  await makeLogin(login, { activeUid: UID_A })
  const partsA = await makeAccount(login, UID_A, { state: 'active' })
  const partsB = await makeAccount(login, UID_B, { state: 'revoked', session: '' }) // 空 session 不算已登录
  // 顶层杂项与非 uid 名字的目录不该被当成账号
  await writeFile(join(login, 'notes.txt'), 'x')
  await mkdir(join(login, '.hidden'), { recursive: true })

  const before = await treeOf(login)
  const { value: res, printed } = await quietly(() => cv.scanCliAccounts())

  assert.equal(res.activeUid, UID_A)
  assert.deepEqual(res.accounts.map((a) => a.uid), [UID_B, UID_A].sort())
  const a = res.accounts.find((row) => row.uid === UID_A)
  const b = res.accounts.find((row) => row.uid === UID_B)
  assert.deepEqual(Object.keys(a).sort(), ['bytes', 'generationState', 'hasSession', 'uid'])
  assert.equal(a.hasSession, true)
  assert.equal(a.generationState, 'active')
  assert.equal(a.bytes, Object.values(partsA).reduce((sum, buf) => sum + buf.length, 0))
  assert.equal(b.hasSession, false)
  assert.equal(b.generationState, 'revoked')
  assert.equal(b.bytes, Object.values(partsB).reduce((sum, buf) => sum + buf.length, 0))

  // 只读：源目录文件逐字节未变
  const after = await treeOf(login)
  assert.deepEqual([...after.files.keys()].sort(), [...before.files.keys()].sort())
  for (const rel of before.files.keys()) assert.equal(sha(after.files.get(rel)), sha(before.files.get(rel)), rel)

  // 返回值与控制台输出都不带 session / generation token / device 内容
  const visible = JSON.stringify(res) + printed
  for (const marker of ['FAKE-SESSION', 'GEN-TOKEN', 'DCSW1', 'TOP-GEN-TOKEN']) {
    assert.equal(visible.includes(marker), false, `不应出现 ${marker}`)
  }
})

test('scanCliAccounts：目录不存在返回空结果；缺 account 或 account 损坏时 activeUid 为 null', async () => {
  const { login } = await fresh('scan-edge')
  assert.deepEqual(await cv.scanCliAccounts(), { activeUid: null, accounts: [] })
  await makeLogin(login)
  await makeAccount(login, UID_A)
  const res = await cv.scanCliAccounts()
  assert.equal(res.activeUid, null)
  assert.deepEqual(res.accounts.map((a) => a.uid), [UID_A])
  await writeFile(join(login, 'account'), '{not json')
  assert.equal((await cv.scanCliAccounts()).activeUid, null)
})

test('importCliAccount / exportCliAccount：往返逐字节一致，空目录保留，device 不入库，落盘非明文', async () => {
  const { base, login, vault } = await fresh('roundtrip')
  await makeLogin(login, { activeUid: UID_A })
  const partsA = await makeAccount(login, UID_A)
  const partsB = await makeAccount(login, UID_B, { state: 'revoked' })
  // 即便 uid 目录里混进同名 device 文件，也不该入库
  await writeFile(join(login, UID_A, 'device'), Buffer.from('DCSW1-INNER-DEVICE'))

  assert.deepEqual(await cv.importCliAccount(UID_A), { uid: UID_A })
  assert.deepEqual(await cv.importCliAccount(UID_B), { uid: UID_B })

  const listed = await cv.listVaultCliAccounts()
  assert.deepEqual(listed.map((row) => row.uid), [UID_A, UID_B])
  for (const row of listed) {
    assert.deepEqual(Object.keys(row).sort(), ['addedAt', 'uid'])
    assert.equal(typeof row.addedAt, 'number')
    assert.ok(row.addedAt > 0)
  }

  // 落盘检查：meta.json 只有元数据；payload.bin 是密文，搜不到任何明文标记
  const metaText = await readFile(join(vault, UID_A, 'meta.json'), 'utf8')
  const payloadRaw = await readFile(join(vault, UID_A, 'payload.bin'))
  for (const marker of ['FAKE-SESSION', 'GEN-TOKEN', 'DCSW1', 'TOP-GEN-TOKEN']) {
    assert.equal(metaText.includes(marker), false, `meta.json 不应含 ${marker}`)
    assert.equal(payloadRaw.includes(Buffer.from(marker)), false, `payload.bin 不应含明文 ${marker}`)
  }
  const meta = JSON.parse(metaText)
  assert.equal(meta.uid, UID_A)
  assert.equal(meta.files.some((f) => f.rel === 'device'), false)
  assert.equal(meta.files.some((f) => f.rel.startsWith('device')), false)
  assert.equal(meta.files.find((f) => f.rel === 'session').sha256, sha(partsA.session))
  assert.equal(meta.files.find((f) => f.rel === 'db_storage.json').size, partsA['db_storage.json'].length)

  // 导出到全新的 H1 风格登录根（toDir 就是登录根，不是 profile 根）
  const toDir = join(base, 'profile-a', 'AppData', 'Local', 'doubao_cli', 'doubao-cli-pc-login')
  const expA = await cv.exportCliAccount(UID_A, { toDir })
  assert.deepEqual(expA, { uid: UID_A, dir: join(resolve(toDir), UID_A), files: 4 })
  const exported = await treeOf(expA.dir)
  const src = await treeOf(join(login, UID_A))
  const expectRels = [...src.files.keys()].filter((rel) => rel !== 'device').sort()
  assert.deepEqual([...exported.files.keys()].sort(), expectRels)
  for (const rel of expectRels) assert.equal(sha(exported.files.get(rel)), sha(src.files.get(rel)), rel)
  assert.equal(exported.files.has('device'), false, 'device 不应被恢复')
  // 空目录也恢复（CLI 的 local-tools 层级要完整）
  assert.deepEqual(exported.dirs, src.dirs)
  assert.ok(exported.dirs.includes('local-tools/artifacts/kept-empty'))
  // 登录根下的 account 指针指向恢复的账号
  assert.deepEqual(JSON.parse(await readFile(join(toDir, 'account'), 'utf8')), { format: 1, user_id: UID_A })

  // 第二个账号单独恢复到另一个根，内容不串
  const toDirB = join(base, 'profile-b', 'login-root')
  const expB = await cv.exportCliAccount(UID_B, { toDir: toDirB })
  assert.equal(expB.files, 4)
  assert.equal(expB.dir, join(resolve(toDirB), UID_B))
  assert.equal(await readFile(join(expB.dir, 'session'), 'utf8'), partsB.session.toString('utf8'))
  assert.deepEqual(JSON.parse(await readFile(join(toDirB, 'account'), 'utf8')), { format: 1, user_id: UID_B })

  // 导出不碰系统 CLI 目录：account 仍是 A，两个 uid 目录原样都在
  assert.equal(JSON.parse(await readFile(join(login, 'account'), 'utf8')).user_id, UID_A)
  assert.equal((await stat(join(login, UID_A, 'session'))).isFile(), true)
  assert.equal((await stat(join(login, UID_B, 'session'))).isFile(), true)
})

test('importCliAccount：默认拒绝覆盖已有条目，force 才覆盖；缺失/非法 uid 报可读错误', async () => {
  const { base, login, vault } = await fresh('force')
  await makeLogin(login, { activeUid: UID_A })
  await makeAccount(login, UID_A, { session: 'FAKE-SESSION-v1' })
  await cv.importCliAccount(UID_A)

  await writeFile(join(login, UID_A, 'session'), Buffer.from('FAKE-SESSION-v2'))
  await assert.rejects(() => cv.importCliAccount(UID_A), /已经有账号/)
  const out1 = join(base, 'out1')
  await cv.exportCliAccount(UID_A, { toDir: out1 })
  assert.equal(await readFile(join(out1, UID_A, 'session'), 'utf8'), 'FAKE-SESSION-v1')

  await cv.importCliAccount(UID_A, { force: true })
  const out2 = join(base, 'out2')
  await cv.exportCliAccount(UID_A, { toDir: out2 })
  assert.equal(await readFile(join(out2, UID_A, 'session'), 'utf8'), 'FAKE-SESSION-v2')

  // 覆盖后库里仍只有一条，且没有临时/旧目录残留
  assert.deepEqual((await cv.listVaultCliAccounts()).map((row) => row.uid), [UID_A])
  const leftovers = (await readdir(vault)).filter((name) => name.startsWith('.tmp') || name.startsWith('.old'))
  assert.deepEqual(leftovers, [])

  await assert.rejects(() => cv.importCliAccount('9999999999999999'), /没有账号 9999999999999999 的目录/)
  await assert.rejects(() => cv.importCliAccount('../escape'), /uid 不合法/)
  await assert.rejects(() => cv.importCliAccount('a/b'), /uid 不合法/)
  await assert.rejects(() => cv.importCliAccount(''), /uid 不合法/)
})

test('exportCliAccount：库里没有抛 CLI_VAULT_NOT_FOUND；备份被篡改则校验失败且不写目标', async () => {
  const { base, login, vault } = await fresh('export-errors')
  await makeLogin(login, { activeUid: UID_A })
  await makeAccount(login, UID_A)

  await assert.rejects(() => cv.exportCliAccount(UID_A, { toDir: join(base, 'x') }), (error) => {
    assert.equal(error.code, 'CLI_VAULT_NOT_FOUND')
    assert.match(error.message, /CLI 凭据库里没有账号/)
    return true
  })
  await assert.rejects(() => cv.exportCliAccount('..', { toDir: join(base, 'x') }), /uid 不合法/)
  await assert.rejects(() => cv.exportCliAccount(UID_A), /需要 toDir/)

  await cv.importCliAccount(UID_A)
  const metaFile = join(vault, UID_A, 'meta.json')
  const meta = JSON.parse(await readFile(metaFile, 'utf8'))
  meta.files.find((f) => f.rel === 'session').sha256 = '0'.repeat(64)
  await writeFile(metaFile, JSON.stringify(meta))
  const toDir = join(base, 'tampered')
  await assert.rejects(() => cv.exportCliAccount(UID_A, { toDir }), /校验失败/)
  // 先校验后落盘：目标目录里不能留下半套文件
  await assert.rejects(() => stat(join(toDir, UID_A)), { code: 'ENOENT' })
})

test('setActiveCliAccount：原子写 account，切回旧值可读回；缺失 uid 拒绝且旧指针不变', async () => {
  const { login, vault } = await fresh('active')
  await makeLogin(login, { activeUid: UID_A })
  await makeAccount(login, UID_A)
  await makeAccount(login, UID_B)

  const res = await cv.setActiveCliAccount(UID_B)
  assert.equal(res.uid, UID_B)
  const raw = await readFile(join(login, 'account'), 'utf8')
  assert.equal(raw, JSON.stringify({ format: 1, user_id: UID_B }))
  assert.deepEqual(JSON.parse(raw), { format: 1, user_id: UID_B })
  // 没有临时文件残留；索引里的 activeUid 跟着指针走
  assert.equal((await readdir(login)).some((name) => name.endsWith('.part')), false)
  assert.equal(JSON.parse(await readFile(join(vault, 'index.json'), 'utf8')).activeUid, UID_B)

  // 切回旧账号：旧值仍可完整读回，两个账号目录都没被动过
  await cv.setActiveCliAccount(UID_A)
  assert.deepEqual(JSON.parse(await readFile(join(login, 'account'), 'utf8')), { format: 1, user_id: UID_A })
  assert.equal((await stat(join(login, UID_A))).isDirectory(), true)
  assert.equal((await stat(join(login, UID_B))).isDirectory(), true)

  // 失败路径：不存在的 uid / 非法 uid 都拒绝，旧指针原样可读
  await assert.rejects(() => cv.setActiveCliAccount('9999999999999999'), /没有账号 9999999999999999 的目录/)
  await assert.rejects(() => cv.setActiveCliAccount('../x'), /uid 不合法/)
  assert.deepEqual(JSON.parse(await readFile(join(login, 'account'), 'utf8')), { format: 1, user_id: UID_A })
  assert.equal((await readdir(login)).some((name) => name.endsWith('.part')), false)
})

test('setActiveCliAccount：rename 失败时清理临时文件，不留半个 account', async () => {
  const { login } = await fresh('atomic-fail')
  await makeLogin(login, { activeUid: UID_A })
  await makeAccount(login, UID_A)
  // 把 account 占位成目录：rename 临时文件到它上面必然失败（Windows EPERM / POSIX EISDIR）
  await rm(join(login, 'account'))
  await mkdir(join(login, 'account'))
  await assert.rejects(() => cv.setActiveCliAccount(UID_A), /写入 CLI 活跃账号失败/)
  const names = await readdir(login)
  assert.equal(names.some((name) => name.endsWith('.part')), false, '失败后不应残留临时文件')
  assert.equal((await stat(join(login, 'account'))).isDirectory(), true)
})

test('snapshotCliLoginDir：整目录加密备份；返回清单只含路径/大小/hash，不改源目录', async () => {
  const { login, vault } = await fresh('snapshot')
  await makeLogin(login, { activeUid: UID_A })
  await makeAccount(login, UID_A, { state: 'active' })
  await makeAccount(login, UID_B, { state: 'revoked' })
  const before = await treeOf(login)

  const { value: snap, printed } = await quietly(() => cv.snapshotCliLoginDir({ tag: 'before test/1' }))
  assert.deepEqual(Object.keys(snap).sort(), ['dir', 'files', 'sha256'])
  assert.equal(snap.dir.startsWith(join(vault, '.snapshots')), true)
  assert.match(basename(snap.dir), /^login-\d{8}T\d{6}Z-before_test_1$/)

  const expectRels = [...before.files.keys()].sort()
  assert.deepEqual(snap.files.map((f) => f.rel), expectRels)
  for (const f of snap.files) {
    assert.deepEqual(Object.keys(f).sort(), ['rel', 'sha256', 'size'])
    const buf = before.files.get(f.rel)
    assert.equal(f.size, buf.length)
    assert.equal(f.sha256, sha(buf))
  }
  // 备份目录只保存 .enc 文件，源凭据不会以明文出现在快照中
  const copied = await treeOf(snap.dir)
  assert.deepEqual([...copied.files.keys()].sort(), expectRels.map((rel) => `${rel}.enc`).sort())
  for (const rel of copied.files.keys()) assert.equal(rel.endsWith('.enc'), true)
  assert.equal([...copied.files.values()].some((buf) => buf.includes(Buffer.from('FAKE-SESSION'))), false)

  // 顶层 sha256 是清单聚合摘要：可独立复算，同内容重复快照得到同一个值、不同目录
  const manifest = snap.files.map((f) => `${f.sha256}  ${f.rel}\n`).join('')
  assert.equal(snap.sha256, sha(Buffer.from(manifest)))
  const again = await cv.snapshotCliLoginDir({ tag: 'before test/1' })
  assert.equal(again.sha256, snap.sha256)
  assert.notEqual(again.dir, snap.dir)

  // 返回值和输出不带任何凭据内容
  const visible = JSON.stringify(snap) + printed
  for (const marker of ['FAKE-SESSION', 'GEN-TOKEN', 'DCSW1', 'TOP-GEN-TOKEN']) {
    assert.equal(visible.includes(marker), false, `快照返回/输出不应含 ${marker}`)
  }

  // 源目录没被改动
  const after = await treeOf(login)
  for (const rel of expectRels) assert.equal(sha(after.files.get(rel)), sha(before.files.get(rel)), rel)
})

test('snapshotCliLoginDir：登录目录不存在时报可读错误', async () => {
  await fresh('snapshot-missing')
  await assert.rejects(() => cv.snapshotCliLoginDir({ tag: 'x' }), /找不到豆包 CLI 登录目录/)
})

test('listVaultCliAccounts / removeVaultCliAccount：只删库内备份，系统 CLI 目录不动', async () => {
  const { login, vault } = await fresh('remove')
  await makeLogin(login, { activeUid: UID_A })
  await makeAccount(login, UID_A)
  await makeAccount(login, UID_B)
  assert.deepEqual(await cv.listVaultCliAccounts(), [])

  await cv.importCliAccount(UID_A)
  await cv.importCliAccount(UID_B)
  assert.deepEqual((await cv.listVaultCliAccounts()).map((row) => row.uid), [UID_A, UID_B])

  assert.equal(await cv.removeVaultCliAccount(UID_A), true)
  assert.deepEqual((await cv.listVaultCliAccounts()).map((row) => row.uid), [UID_B])
  await assert.rejects(() => stat(join(vault, UID_A)), { code: 'ENOENT' })

  // 系统 CLI 目录完好：两个 uid 目录与 account 指针都在
  assert.equal((await stat(join(login, UID_A))).isDirectory(), true)
  assert.equal((await stat(join(login, UID_B))).isDirectory(), true)
  assert.equal(JSON.parse(await readFile(join(login, 'account'), 'utf8')).user_id, UID_A)
  assert.equal((await stat(join(login, 'device'))).isFile(), true)

  assert.equal(await cv.removeVaultCliAccount(UID_A), false)
  await assert.rejects(() => cv.removeVaultCliAccount('../login'), /uid 不合法/)
  assert.equal((await stat(login)).isDirectory(), true)

  assert.equal(await cv.removeVaultCliAccount(UID_B), true)
  assert.deepEqual(await cv.listVaultCliAccounts(), [])
  assert.deepEqual(JSON.parse(await readFile(join(vault, 'index.json'), 'utf8')).accounts, [])
})

test('清理临时目录', async () => {
  await rm(sandbox, { recursive: true, force: true })
})
