import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { AcpClient, isPathInside, permissionDecision } from '../lib/acp.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fakeArgs = [join(here, 'fixtures', 'fake-acp-agent.mjs')]

const options = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
]

/** 造一条授权请求 */
function request(kind, locations, extra = {}) {
  return {
    sessionId: 's1',
    toolCall: { toolCallId: 'tc-1', kind, ...(locations ? { locations: locations.map((path) => ({ path })) } : {}) },
    options,
    ...extra,
  }
}

test('isPathInside：目录内的算里面，前缀相同但不是一个目录的不算', () => {
  assert.equal(isPathInside('E:\\miao-lab\\proj', 'E:\\miao-lab\\proj\\a.txt'), true)
  assert.equal(isPathInside('E:\\miao-lab\\proj', 'E:\\miao-lab\\proj2\\a.txt'), false, 'proj2 不是 proj 的子目录')
  assert.equal(isPathInside('E:\\miao-lab\\proj', 'F:\\miao-lab\\proj\\a.txt'), false, '换盘不算')
  assert.equal(isPathInside('/home/u/proj', '/home/u/proj/src/a.js'), true)
  assert.equal(isPathInside('/home/u/proj', '/home/u/proj/../secrets'), false, '.. 跳出去不算')
  assert.equal(isPathInside('', '/x'), false)
})

test('工作目录内的编辑放行、目录外的编辑拒绝', () => {
  assert.equal(permissionDecision(request('edit', ['E:\\proj\\a.js']), { cwd: 'E:\\proj' }).outcome.optionId, 'allow_once')
  assert.equal(permissionDecision(request('edit', ['C:\\Windows\\a.js']), { cwd: 'E:\\proj' }).outcome.optionId, 'reject_once')
  // 多个路径里有一个在目录外就不批
  assert.equal(
    permissionDecision(request('edit', ['E:\\proj\\a.js', 'E:\\other\\b.js']), { cwd: 'E:\\proj' }).outcome.optionId,
    'reject_once',
  )
})

test('CLI 没给路径时编辑照常放行（不然正常编辑全被拒）', () => {
  assert.equal(permissionDecision(request('edit', undefined), { cwd: 'E:\\proj' }).outcome.optionId, 'allow_once')
})

test('读类与命令执行放行', () => {
  assert.equal(permissionDecision(request('read', ['C:\\Windows\\a']), { cwd: 'E:\\proj' }).outcome.optionId, 'allow_once')
  assert.equal(permissionDecision(request('search', []), { cwd: 'E:\\proj' }).outcome.optionId, 'allow_once')
  assert.equal(permissionDecision(request('execute', undefined), { cwd: 'E:\\proj' }).outcome.optionId, 'allow_once')
})

test('删除默认拒绝，显式打开也要在目录内', () => {
  assert.equal(permissionDecision(request('delete', ['E:\\proj\\a']), { cwd: 'E:\\proj' }).outcome.optionId, 'reject_once')
  assert.equal(
    permissionDecision(request('delete', ['E:\\proj\\a']), { cwd: 'E:\\proj', allowDelete: true }).outcome.optionId,
    'allow_once',
  )
  assert.equal(
    permissionDecision(request('delete', ['C:\\Windows\\a']), { cwd: 'E:\\proj', allowDelete: true }).outcome.optionId,
    'reject_once',
  )
  assert.equal(
    permissionDecision(request('delete', undefined), { cwd: 'E:\\proj', allowDelete: true }).outcome.optionId,
    'reject_once',
    '不知道删哪儿的时候不批',
  )
})

test('不认识的工具类型按路径判，越界拒绝', () => {
  assert.equal(permissionDecision(request('other', ['D:\\x']), { cwd: 'E:\\proj' }).outcome.optionId, 'reject_once')
  assert.equal(permissionDecision(request('other', ['E:\\proj\\x']), { cwd: 'E:\\proj' }).outcome.optionId, 'allow_once')
})

test('没有 allow_once 就挑同类或永远，没有拒绝项就回 cancelled', () => {
  const sameType = {
    sessionId: 's1',
    toolCall: { kind: 'read' },
    options: [{ optionId: 'allow_same', kind: 'allow_same_type' }, { optionId: 'no', kind: 'reject_once' }],
  }
  assert.equal(permissionDecision(sameType, { cwd: '/p' }).outcome.optionId, 'allow_same')

  const noOptions = { sessionId: 's1', toolCall: { kind: 'read' }, options: [] }
  assert.equal(permissionDecision(noOptions, { cwd: '/p' }).outcome.outcome, 'cancelled')

  const rejectWithoutOptions = { sessionId: 's1', toolCall: { kind: 'edit', locations: [{ path: '/elsewhere/a' }] }, options: [] }
  assert.equal(permissionDecision(rejectWithoutOptions, { cwd: '/p' }).outcome.outcome, 'cancelled')
})

test('AcpClient 把会话的 cwd 交给授权策略', async () => {
  const seen = []
  const c = new AcpClient({
    exe: process.execPath,
    args: fakeArgs,
    idleMs: 0,
    requestHandler: async (method, params, client) => {
      if (method !== 'session/request_permission') return undefined
      const cwd = client.cwdForSession(params?.sessionId)
      seen.push(cwd)
      return permissionDecision(params, { cwd })
    },
  })
  try {
    await c.newSession(process.cwd())
    const chunks = []
    c.onUpdate((params) => {
      const update = params?.update
      if (update?.sessionUpdate === 'agent_message_chunk') chunks.push(update.content?.text ?? '')
    })
    // 假 CLI 要写的是当前目录下的 fake.txt：在会话 cwd 里 → 放行
    await c.prompt('fake-session-1', '帮我写个文件')
    assert.equal(seen[0], process.cwd())
    assert.equal(chunks.join(''), 'WRITE_OK', '目录内的写应该被批准')
  } finally {
    c.stop()
  }
})

test('同一个会话换到别的 cwd 建的：目录外的写被拒', async () => {
  const c = new AcpClient({
    exe: process.execPath,
    args: fakeArgs,
    idleMs: 0,
    requestHandler: async (method, params, client) => {
      if (method !== 'session/request_permission') return undefined
      return permissionDecision(params, { cwd: client.cwdForSession(params?.sessionId) })
    },
  })
  try {
    // 会话 cwd 设在 tmp，假 CLI 要写的 fake.txt 在当前目录 → 属于目录外
    await c.newSession(join(process.cwd(), 'test'))
    const chunks = []
    c.onUpdate((params) => {
      const update = params?.update
      if (update?.sessionUpdate === 'agent_message_chunk') chunks.push(update.content?.text ?? '')
    })
    await c.prompt('fake-session-1', '帮我写个文件')
    assert.equal(chunks.join(''), 'WRITE_DENIED', '目录外的写应该被拒')
  } finally {
    c.stop()
  }
})
