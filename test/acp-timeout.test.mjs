import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { writeFile, rm } from 'node:fs/promises'
import { AcpClient } from '../lib/acp.mjs'
import { chatAcp, DEFAULT_IDLE_MS, DEFAULT_HARD_MS } from '../lib/acp-chat.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const WORKDIR = tmpdir()
const fakeExe = process.execPath
const fakeArgs = [join(here, 'fixtures', 'fake-acp-agent.mjs')]

async function drain(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const events = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) {
      const line = part.split('\n').find((l) => l.startsWith('data: '))
      if (!line) continue
      const payload = line.slice(6)
      if (payload === '[DONE]') { events.push('[DONE]'); continue }
      try { events.push(JSON.parse(payload)) } catch { /* 忽略 */ }
    }
  }
  return events
}

function makeClient(mode) {
  if (mode) process.env.FAKE_ACP_MODE = mode
  else delete process.env.FAKE_ACP_MODE
  return new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })
}

function makeSessions() {
  const map = new Map()
  return { map, async get(k) { return map.get(k) }, async put(k, v) { map.set(k, v) } }
}

function makeRequest(model = 'acp-x', text = '你好') {
  return new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: text }] }),
  })
}

test('默认超时值：空闲 3 分钟、硬上限 10 分钟', () => {
  // 短对话实测 p90 首字 11.4 秒、极值 38 秒；但长任务首次输出实测能到 115 秒
  // （issue #36），90 秒会被误杀，提到 3 分钟。
  assert.equal(DEFAULT_IDLE_MS, 180_000)
  assert.equal(DEFAULT_HARD_MS, 10 * 60 * 1000)
  assert.ok(DEFAULT_IDLE_MS > 116_000, '空闲阈值要覆盖长任务首次输出的实测值')
})

test('一直有输出时，即使总时长超过空闲阈值也不切断', async () => {
  // 假 agent 每 300ms 推一个字，共 8 个 = 2.4 秒；空闲阈值设 1 秒。
  // 如果实现成「固定总时长」就会被切，实现成「空闲超时」就该正常跑完。
  const client = makeClient('dribble')
  try {
    const response = await chatAcp(
      { client, sessions: makeSessions(), keyOf: () => 'k', idleMs: 1000 },
      makeRequest(),
    )
    const events = await drain(response)
    const text = events
      .filter((e) => e !== '[DONE]')
      .map((e) => e?.choices?.[0]?.delta?.content ?? '')
      .join('')
    assert.equal(text, '一二三四五六七八', '八个字都要收到')
    assert.ok(!events.some((e) => e?.error), `不该出现错误帧：${JSON.stringify(events.find((e) => e?.error))}`)
    assert.ok(events.includes('[DONE]'))
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('静默超过空闲阈值时中断，并给出可读的原因', async () => {
  const client = makeClient('slow')
  try {
    const response = await chatAcp(
      { client, sessions: makeSessions(), keyOf: () => 'k', idleMs: 600 },
      makeRequest(),
    )
    const started = Date.now()
    const events = await drain(response)
    const elapsed = Date.now() - started
    const error = events.find((e) => e?.error)
    assert.ok(error, '应该有一个 error 帧')
    assert.equal(error.error.code, 'acp_idle_timeout')
    assert.match(error.error.message, /秒没有任何输出/)
    assert.ok(elapsed < 5000, `不该等太久，实际 ${elapsed}ms`)
    assert.ok(events.includes('[DONE]'), '错误之后也要收尾')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('中断时会通知 CLI 取消，不让它在后台白跑', async () => {
  const client = makeClient('slow')
  const cancelled = []
  try {
    const originalCancel = client.cancel.bind(client)
    client.cancel = (sid) => { cancelled.push(sid); return originalCancel(sid) }
    const response = await chatAcp(
      { client, sessions: makeSessions(), keyOf: () => 'k', idleMs: 500 },
      makeRequest(),
    )
    await drain(response)
    assert.equal(cancelled.length, 1, '应该发了 session/cancel')
    assert.equal(cancelled[0], 'fake-session-1')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('CLI 发 fs 请求期间不算空闲，不被空闲超时切断（issue #36）', async () => {
  // 模拟 CLI 边干活边向客户端要文件内容：每 400ms 一次 fs 请求，共 3 次。
  // 配合 idleMs=700：若 fs 请求不重置空闲计时器，第一次 400ms 后不会被切，
  // 但接下 400+400ms 之间的距离会超过 700ms 被切。只有「请求算活动」才跑得完。
  const file = join(tmpdir(), `acp-fs-${process.pid}-${Date.now()}.txt`)
  await writeFile(file, 'hi', 'utf8')
  process.env.FAKE_ACP_MODE = 'fsidle'
  process.env.FAKE_ACP_READ_PATH = file
  const client = new AcpClient({
    exe: fakeExe,
    args: fakeArgs,
    idleMs: 0,
    requestHandler: async (method) => (method === 'fs/read_text_file' ? { content: 'hi' } : undefined),
  })
  try {
    const response = await chatAcp(
      { client, sessions: makeSessions(), keyOf: () => 'k', idleMs: 700 },
      makeRequest(),
    )
    const events = await drain(response)
    const text = events
      .filter((e) => e !== '[DONE]')
      .map((e) => e?.choices?.[0]?.delta?.content ?? '')
      .join('')
    assert.equal(text, '012', '三次 fs 请求都完成')
    assert.ok(!events.some((e) => e?.error), `不该出现错误帧：${JSON.stringify(events.find((e) => e?.error))}`)
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
    delete process.env.FAKE_ACP_READ_PATH
    await rm(file, { force: true })
  }
})
