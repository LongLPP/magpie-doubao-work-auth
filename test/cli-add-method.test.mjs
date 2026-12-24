import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 「从本机豆包 CLI 账号添加」这个登录方式：点进来先检测装没装 CLI，没装就
// 给「帮你装 / 打开安装说明」，装了就把本机已登录的 CLI 账号列出来挑。
const sandbox = await mkdtemp(join(tmpdir(), 'cli-add-method-test-'))
const fakeCli = join(sandbox, 'cli', 'doubao.exe')
const loginDir = join(sandbox, 'login')
process.env.DOUBAO_CLI_PATH = fakeCli
process.env.DOUBAO_CLI_LOGIN_DIR = loginDir
process.env.DOUBAO_CLI_VAULT_DIR = join(sandbox, 'cli-vault')
process.env.DOUBAO_WORK_CACHE = join(sandbox, 'cache')
process.env.DOUBAO_WORK_VAULT = join(sandbox, 'web-vault')
process.env.LOCALAPPDATA = join(sandbox, 'localappdata')
process.env.APPDATA = join(sandbox, 'appdata')
process.env.USERPROFILE = join(sandbox, 'profile')
process.env.HOME = join(sandbox, 'profile')

const { default: DoubaoPodPlugin } = await import('../index.mjs')
const { _internal: cliInstallInternal, resetInstallState, CLI_DOC_URL } = await import('../lib/cli-install.mjs')
const hooks = await DoubaoPodPlugin({})
const method = hooks.auth.methods.find((m) => String(m.label).includes('本机豆包 CLI'))
after(() => rm(sandbox, { recursive: true, force: true }))

async function removeCli() { await rm(fakeCli, { force: true }) }
async function installFakeCli() {
  await mkdir(join(fakeCli, '..'), { recursive: true })
  await writeFile(fakeCli, '')
}

test('没装 CLI：点进来第一问就是「帮你装 / 看安装说明」', async () => {
  resetInstallState()
  await removeCli()
  assert.ok(method && typeof method.ask === 'function', '这个方法要有 ask 钩子')
  const q = await method.ask({})
  assert.equal(q.type, 'select')
  assert.equal(q.key, 'cliAction')
  const values = q.options.map((o) => o.value)
  assert.deepEqual(values, ['install', 'docs'])
  assert.match(q.message, /没检测到豆包 CLI/)
})

test('选了动作或账号之后 ask 不再追问', async () => {
  const q1 = await method.ask({ cliAction: 'install' })
  const q2 = await method.ask({ cliUid: '123456' })
  assert.equal(q1, null)
  assert.equal(q2, null)
})

test('装了 CLI 且有已登录账号：把账号列出来选（不再是手填用户 ID）', async () => {
  await installFakeCli()
  await mkdir(join(loginDir, '1000000000009001'), { recursive: true })
  await writeFile(join(loginDir, '1000000000009001', 'session'), 'x')
  await mkdir(join(loginDir, '1000000000009002'), { recursive: true }) // 没 session：没登录
  const q = await method.ask({})
  assert.equal(q.type, 'select')
  assert.equal(q.key, 'cliUid')
  assert.deepEqual(q.options.map((o) => o.value), ['1000000000009001'], '只列已登录的')
})

test('装了 CLI 但一个账号都没登录：交给 authorize 报「还没登录」', async () => {
  await rm(join(loginDir, '1000000000009002'), { recursive: true, force: true })
  await rm(join(loginDir, '1000000000009001'), { recursive: true, force: true })
  const q = await method.ask({})
  assert.equal(q, null)
})

test('选「打开安装说明」：用系统浏览器打开 npm 页面，并告诉用户下一步', async () => {
  const opened = []
  cliInstallInternal.setOpener(async (url) => { opened.push(url); return true })
  try {
    const result = await method.authorize({ cliAction: 'docs' })
    assert.equal(result.type, 'failed')
    assert.match(result.error, /已打开安装说明/)
    assert.match(result.error, /doubao login/)
    assert.deepEqual(opened, [CLI_DOC_URL])
  } finally {
    cliInstallInternal.setOpener(null)
  }
})

test('没装 CLI 又没选动作（老版 magpie 走静态 prompts）：报错里带手动安装命令', async () => {
  await removeCli()
  const result = await method.authorize({ cliUid: '1000000000009001' })
  assert.equal(result.type, 'failed')
  assert.match(result.error, /还没装豆包 CLI/)
  assert.match(result.error, /npm i -g @bytedance\/doubao-cli/)
})

test('装了 CLI、选了一个已登录的账号：返回 source=cli 的成功凭据', async () => {
  await installFakeCli()
  const uid = '1000000000009001'
  await mkdir(join(loginDir, uid), { recursive: true })
  await writeFile(join(loginDir, uid, 'session'), 'x')
  await writeFile(join(loginDir, uid, 'generation'), JSON.stringify({ format: 1, generation: 'G', state: 'active' }))
  const result = await method.authorize({ cliUid: uid })
  assert.equal(result.type, 'success')
  assert.equal(result.accountId, uid)
  const key = JSON.parse(result.key)
  assert.equal(key.source, 'cli')
  assert.equal(key.cliUid, uid)
})

test('没选账号但本机只有一个已登录账号：自动用它', async () => {
  const result = await method.authorize({})
  assert.equal(result.type, 'success')
  assert.equal(result.accountId, '1000000000009001')
})

test('选了没登录的账号：明确说没登录', async () => {
  await mkdir(join(loginDir, '1000000000009003'), { recursive: true })
  const result = await method.authorize({ cliUid: '1000000000009003' })
  assert.equal(result.type, 'failed')
  assert.match(result.error, /还没登录/)
})
