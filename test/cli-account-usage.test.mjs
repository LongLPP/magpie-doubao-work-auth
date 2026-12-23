import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 所有数据都落临时目录，且不指向真 CLI：这里只测 index.mjs 里 usage/checkin
// 对 source === 'cli' 账号的分流，不会去起豆包 CLI。
const sandbox = await mkdtemp(join(tmpdir(), 'cli-account-usage-test-'))
process.env.DOUBAO_CLI_LOGIN_DIR = join(sandbox, 'login')
process.env.DOUBAO_CLI_VAULT_DIR = join(sandbox, 'cli-vault')
process.env.DOUBAO_WORK_CACHE = join(sandbox, 'cache')
process.env.DOUBAO_WORK_VAULT = join(sandbox, 'web-vault')
process.env.DOUBAO_CLI_PATH = join(sandbox, 'no-cli-here', 'doubao.exe')
process.env.LOCALAPPDATA = join(sandbox, 'localappdata')
process.env.APPDATA = join(sandbox, 'appdata')
process.env.USERPROFILE = join(sandbox, 'profile')
process.env.HOME = join(sandbox, 'profile')

const { default: DoubaoPodPlugin } = await import('../index.mjs')
const hooks = await DoubaoPodPlugin({})
after(() => rm(sandbox, { recursive: true, force: true }))

const CLI_UID = '1000000000009001'
const cliAuth = () => ({
  type: 'api',
  key: JSON.stringify({ version: 1, uid: CLI_UID, source: 'cli', cliUid: CLI_UID, bot: '' }),
})
const webAuth = () => ({
  type: 'api',
  key: JSON.stringify({ version: 1, uid: '999000111222', source: 'cookie', bot: '1' }),
})

test('CLI 账号的 usage 不读网页凭据：空额度、不报 credential_missing、不带 signIn（#49）', async () => {
  const result = await hooks.auth.usage(cliAuth)
  assert.deepEqual(result, { windows: [] })
})

test('CLI 账号的 checkin 不碰网页 Session：直接说不适用（#49）', async () => {
  const result = await hooks.auth.checkin(cliAuth)
  assert.equal(result.outcome, 'inactive')
  assert.match(result.message, /CLI 账号/)
})

test('网页账号（Cookie）的 usage 仍走原来的路：缺凭据时照样报 credential_missing + signIn expired', async () => {
  const result = await hooks.auth.usage(webAuth)
  assert.ok(result.error, '网页账号缺凭据应有错误')
  assert.equal(result.signIn, 'expired')
  assert.deepEqual(result.windows, [])
})
