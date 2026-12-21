import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 所有数据都落临时目录：CLI 登录根、凭据库、插件缓存各自注入。
// DOUBAO_CLI_PATH / LOCALAPPDATA 也一起指走：本机真装了豆包 CLI 时 cliAvailable()
// 会成立，acpModels 就真的会去起 `doubao acp serve`（不该在单测里发生）。
const sandbox = await mkdtemp(join(tmpdir(), 'acp-routing-test-'))
process.env.DOUBAO_CLI_LOGIN_DIR = join(sandbox, 'login')
process.env.DOUBAO_CLI_VAULT_DIR = join(sandbox, 'cli-vault')
process.env.DOUBAO_WORK_CACHE = join(sandbox, 'cache')
process.env.DOUBAO_WORK_VAULT = join(sandbox, 'web-vault')
process.env.DOUBAO_CLI_PATH = join(sandbox, 'no-cli-here', 'doubao.exe')
process.env.LOCALAPPDATA = join(sandbox, 'localappdata')
process.env.APPDATA = join(sandbox, 'appdata')
process.env.USERPROFILE = join(sandbox, 'profile')
process.env.HOME = join(sandbox, 'profile')

const { default: DoubaoPodPlugin, _internal } = await import('../index.mjs')
const { envForProfile, profileRootFor } = await import('../lib/acp-profile.mjs')
const { listVaultCliAccounts } = await import('../lib/cli-vault.mjs')

after(() => import('node:fs/promises').then(({ rm }) => rm(sandbox, { recursive: true, force: true })))

const UID_A = '3499125756670539'
const UID_NO_SESSION = '1000000000000002'

// 假 CLI 登录根：一个已登录账号（有 session）+ 一个没有 session 的账号。
await mkdir(join(process.env.DOUBAO_CLI_LOGIN_DIR, UID_A), { recursive: true })
await writeFile(join(process.env.DOUBAO_CLI_LOGIN_DIR, 'account'), JSON.stringify({ format: 1, user_id: UID_A }))
await writeFile(join(process.env.DOUBAO_CLI_LOGIN_DIR, UID_A, 'session'), 'FAKE-SESSION-DO-NOT-PRINT')
await writeFile(join(process.env.DOUBAO_CLI_LOGIN_DIR, UID_A, 'generation'), JSON.stringify({ format: 1, generation: 'G', state: 'active' }))
await mkdir(join(process.env.DOUBAO_CLI_LOGIN_DIR, UID_NO_SESSION), { recursive: true })
await writeFile(join(process.env.DOUBAO_CLI_LOGIN_DIR, UID_NO_SESSION, 'generation'), JSON.stringify({ format: 1, generation: 'G2', state: 'revoked' }))

const hooks = await DoubaoPodPlugin({})
const cliMethod = () => hooks.auth.methods.find((method) => method.prompts?.some((prompt) => prompt.key === 'cliUid'))

// ── resolveCliUid：路由表的三种情况 ─────────────────────────────────────

test('resolveCliUid：binding.cliUid 有值 → 用这个 cliUid', () => {
  assert.equal(_internal.resolveCliUid({ uid: 'web-uid', source: 'cookie', cliUid: UID_A }), UID_A)
  assert.equal(_internal.resolveCliUid({ uid: UID_A, source: 'cli', cliUid: UID_A }), UID_A)
  assert.equal(_internal.resolveCliUid({ cliUid: 123 }), '123')
})

test('resolveCliUid：source === cli 但没有 cliUid → ProviderError 401 invalid_binding', () => {
  for (const binding of [{ uid: UID_A, source: 'cli' }, { uid: UID_A, source: 'cli', cliUid: '   ' }]) {
    assert.throws(() => _internal.resolveCliUid(binding), (error) => {
      assert.equal(error.name, 'ProviderError')
      assert.equal(error.status, 401)
      assert.equal(error.code, 'invalid_binding')
      return true
    })
  }
})

test('resolveCliUid：老网页账号没有 cliUid → null（默认 CLI 账号，不注入 env）', () => {
  assert.equal(_internal.resolveCliUid({ uid: 'web-uid', source: 'cookie' }), null)
  assert.equal(_internal.resolveCliUid({ uid: 'web-uid', source: 'desktop' }), null)
  assert.equal(_internal.resolveCliUid({ uid: 'web-uid' }), null)
})

// ── 新 authorize 方法 ──────────────────────────────────────────────────

test('auth.methods 有「从本机豆包 CLI 账号添加」：keyless api，prompt 校验 cliUid', () => {
  const method = cliMethod()
  assert.ok(method, '没有 cliUid authorize 方法')
  assert.equal(method.type, 'api')
  assert.equal(method.keyless, true)
  assert.match(method.label, /CLI/)
  const prompt = method.prompts.find((item) => item.key === 'cliUid')
  assert.equal(prompt.type, 'text')
  assert.equal(prompt.required, true)
  assert.equal(prompt.validate(UID_A), undefined)
  assert.equal(typeof prompt.validate(''), 'string')
  assert.equal(typeof prompt.validate('has space!'), 'string')
})

test('新 authorize：fixture 里假 CLI 账号 → success + 合法 key JSON', async () => {
  const result = await cliMethod().authorize({ cliUid: UID_A })
  assert.equal(result.type, 'success')
  assert.equal(result.accountId, UID_A)
  assert.deepEqual(JSON.parse(result.key), {
    version: 1,
    uid: UID_A,
    source: 'cli',
    cliUid: UID_A,
    bot: '',
  })
  assert.equal(result.metadata.uid, UID_A)
  assert.equal(result.metadata.source, 'cli')
  assert.match(result.metadata.email, /CLI/)
  assert.ok((await listVaultCliAccounts()).some((account) => account.uid === UID_A), '应该已经导入 CLI 凭据库')
})

test('新 authorize：同一个账号重复添加也成功（凭据库里已有条目）', async () => {
  const result = await cliMethod().authorize({ cliUid: UID_A })
  assert.equal(result.type, 'success')
  assert.equal(result.accountId, UID_A)
})

test('新 authorize：没登录或找不到账号 → failed + 中文错误', async () => {
  const noSession = await cliMethod().authorize({ cliUid: UID_NO_SESSION })
  assert.equal(noSession.type, 'failed')
  assert.match(noSession.error, /登录/)
  assert.ok(noSession.error.length <= 480)

  const missing = await cliMethod().authorize({ cliUid: '9999999999999999' })
  assert.equal(missing.type, 'failed')
  assert.match(missing.error, /没找到/)
})

// ── provider.models：source cli 不走网页 sessionFor ────────────────────

test('provider.models：source cli 的 auth 只返回 acp 模型，不调用网页路', async () => {
  _internal.resetAcpState()
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    throw new Error('source cli 的模型列表不该走网页接口')
  }
  try {
    const provider = { models: { 'web-only': { id: 'web-only' } } }
    const auth = { type: 'api', key: JSON.stringify({ version: 1, uid: UID_A, source: 'cli', cliUid: UID_A, bot: '' }) }
    const models = await hooks.provider.models(provider, { auth })
    assert.deepEqual(models, {})
    assert.equal(models['web-only'], undefined, '不该返回网页模型基线')
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('provider.models：source cli 缺 cliUid → 401 invalid_binding（不悄悄落回网页路）', async () => {
  const auth = { type: 'api', key: JSON.stringify({ version: 1, uid: UID_A, source: 'cli', bot: '' }) }
  await assert.rejects(
    hooks.provider.models({ models: {} }, { auth }),
    (error) => error?.status === 401 && error?.code === 'invalid_binding',
  )
})

// ── getAcpClient：按 cliUid 隔离 env / dataRoot ───────────────────────

test('getAcpClient：cliUid → env/dataRoot 指向隔离根，同一 key 只建一次', async () => {
  _internal.resetAcpState()
  const client = await _internal.getAcpClient(UID_A)
  assert.deepEqual(client.env, envForProfile(UID_A))
  assert.equal(client.dataRoot, profileRootFor(UID_A))
  assert.equal(client.env.USERPROFILE, profileRootFor(UID_A))
  assert.equal(await _internal.getAcpClient(UID_A), client)
  assert.equal(_internal.acpClients.size, 1)
})

test('getAcpClient：null → 老默认路径，不注入 env/dataRoot', async () => {
  _internal.resetAcpState()
  const client = await _internal.getAcpClient(null)
  assert.equal(client.env, null)
  assert.equal(client.dataRoot, null)
  assert.ok(_internal.acpClients.has('__default__'))
})

// 豆包 CLI 的 js-service 是每用户会话一份：两个 client 并存会让后启动的连到
// 先启动的 service，用旧账号出票。这里锁住「全局只有一个活跃 client」的语义。
test('切号：换 cliUid 会停掉旧 client，Map 里只留新账号一把', async () => {
  _internal.resetAcpState()
  const first = await _internal.getAcpClient(UID_A)
  assert.equal(_internal.getActiveAcpKey(), UID_A)

  const other = '2000000000000000'
  const second = await _internal.getAcpClient(other)
  assert.notEqual(second, first)
  assert.equal(_internal.getActiveAcpKey(), other)
  assert.equal(_internal.acpClients.size, 1)
  assert.equal(_internal.acpClients.has(UID_A), false)
  assert.equal(second.dataRoot, profileRootFor(other))
  assert.deepEqual(second.env, envForProfile(other))
  // 旧 client 未被再次取用：它的进程树必须已经被 stopTree() 收掉。
  assert.equal(first.child, null)
})

test('切号：cliUid → null（老网页账号）同样串行，不留下隔离桶 client', async () => {
  _internal.resetAcpState()
  const isolated = await _internal.getAcpClient(UID_A)
  const fallback = await _internal.getAcpClient(null)
  assert.notEqual(fallback, isolated)
  assert.equal(_internal.getActiveAcpKey(), '__default__')
  assert.equal(_internal.acpClients.size, 1)
  assert.equal(fallback.env, null)
  assert.equal(fallback.dataRoot, null)
  assert.equal(isolated.child, null)
})

test('acpModels：模型缓存按 cliUid 分开', async () => {
  _internal.resetAcpState()
  const fakeCli = join(sandbox, 'fake-cli.exe')
  await writeFile(fakeCli, '')
  const previous = process.env.DOUBAO_CLI_PATH
  process.env.DOUBAO_CLI_PATH = fakeCli
  try {
    _internal.acpCatalogs.set('uid-a', { at: Date.now(), models: [{ modelId: 'm-a', name: 'A' }] })
    _internal.acpCatalogs.set('uid-b', { at: Date.now(), models: [{ modelId: 'm-b', name: 'B' }] })
    assert.deepEqual(await _internal.acpModels('uid-a'), [{ modelId: 'm-a', name: 'A' }])
    assert.deepEqual(await _internal.acpModels('uid-b'), [{ modelId: 'm-b', name: 'B' }])
  } finally {
    process.env.DOUBAO_CLI_PATH = previous
  }
})

test('acpModels：非活跃账号有缓存时直接返回自己的缓存，不切号', async () => {
  _internal.resetAcpState()
  const fakeCli = join(sandbox, 'fake-cli.exe')
  await writeFile(fakeCli, '')
  const previous = process.env.DOUBAO_CLI_PATH
  process.env.DOUBAO_CLI_PATH = fakeCli
  try {
    const active = await _internal.getAcpClient('uid-a')
    assert.equal(_internal.getActiveAcpKey(), 'uid-a')
    const bModels = [{ modelId: 'person-deepseek-v4-1-flash', name: 'B' }]
    // 故意放一份过期的缓存：非活跃账号照样返回，只是不去刷新。
    _internal.acpCatalogs.set('uid-b', { at: Date.now() - 60 * 60 * 1000, models: bModels })
    assert.deepEqual(await _internal.acpModels('uid-b'), bModels)
    assert.deepEqual(await _internal.acpModels('uid-b', true), bModels)
    assert.equal(_internal.getActiveAcpKey(), 'uid-a')
    assert.equal(_internal.acpClients.size, 1)
    assert.equal(_internal.acpClients.has('uid-b'), false)
    assert.equal(await _internal.acpClients.get('uid-a'), active)
  } finally {
    process.env.DOUBAO_CLI_PATH = previous
  }
})

test('acpModels：非活跃账号没缓存时退到活跃账号清单，新账号也能列到 acp 模型且不切号', async () => {
  _internal.resetAcpState()
  const fakeCli = join(sandbox, 'fake-cli.exe')
  await writeFile(fakeCli, '')
  const previous = process.env.DOUBAO_CLI_PATH
  process.env.DOUBAO_CLI_PATH = fakeCli
  try {
    const active = await _internal.getAcpClient('uid-a')
    const aModels = [{ modelId: 'person-deepseek-v4-1-flash', name: 'A' }]
    _internal.acpCatalogs.set('uid-a', { at: Date.now(), models: aModels })

    assert.deepEqual(await _internal.acpModels('uid-b'), aModels)

    const auth = { type: 'api', key: JSON.stringify({ version: 1, uid: 'uid-b', source: 'cli', cliUid: 'uid-b', bot: '' }) }
    const models = await hooks.provider.models({}, { auth })
    assert.deepEqual(Object.keys(models), ['acp-deepseek-v4-1-flash'])

    assert.equal(_internal.getActiveAcpKey(), 'uid-a')
    assert.equal(_internal.acpClients.size, 1)
    assert.equal(_internal.acpClients.has('uid-b'), false)
    assert.equal(await _internal.acpClients.get('uid-a'), active)
  } finally {
    process.env.DOUBAO_CLI_PATH = previous
  }
})
