import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDoubaoCli, findNpm, CLI_PACKAGE } from '../lib/cli-install.mjs'

test('findNpm：DOUBAO_CLI_NPM 直接指定', () => {
  const previous = process.env.DOUBAO_CLI_NPM
  process.env.DOUBAO_CLI_NPM = '/custom/npm'
  try {
    assert.equal(findNpm(), '/custom/npm')
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_CLI_NPM
    else process.env.DOUBAO_CLI_NPM = previous
  }
})

test('installDoubaoCli：npm 正常装一次就找到 doubao', async () => {
  const calls = []
  let ok = false
  const result = await installDoubaoCli({
    npm: 'npm',
    installed: () => ok,
    run: async (npm, args) => { calls.push(args.join(' ')); ok = true; return { code: 0, output: 'added 1 package' } },
  })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes(`install -g ${CLI_PACKAGE}`))
  assert.ok(!calls[0].includes('--allow-scripts'))
})

test('installDoubaoCli：npm 拦了 postinstall（#42）→ 带 --allow-scripts 再装一次', async () => {
  const calls = []
  let ok = false
  const result = await installDoubaoCli({
    npm: 'npm',
    installed: () => ok,
    run: async (npm, args) => {
      calls.push(args.join(' '))
      if (args.some((a) => a.startsWith('--allow-scripts='))) { ok = true; return { code: 0, output: 'ok' } }
      return { code: 0, output: 'npm warn install-scripts 1 package has install scripts not yet covered by allowScripts' }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 2)
  assert.ok(calls[1].includes(`--allow-scripts=${CLI_PACKAGE}`), calls[1])
})

test('installDoubaoCli：本机没 npm → reason no-npm，不乱跑', async () => {
  let ran = 0
  const result = await installDoubaoCli({ npm: null, installed: () => false, run: async () => { ran += 1; return { code: 0, output: '' } } })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'no-npm')
  assert.equal(ran, 0)
})

test('installDoubaoCli：装了两次还是找不到 doubao → failed 并带回输出尾巴', async () => {
  const result = await installDoubaoCli({
    npm: 'npm',
    installed: () => false,
    run: async (npm, args) => ({ code: 1, output: `boom ${args.length}` }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'failed')
  assert.match(result.output, /boom/)
})
