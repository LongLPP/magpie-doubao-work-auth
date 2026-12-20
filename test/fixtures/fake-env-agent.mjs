#!/usr/bin/env node
/**
 * 假的 `doubao acp serve`：专门把子进程实际看到的环境变量回传给测试。
 *
 * 为什么单独一个而不复用 fake-acp-agent.mjs：env 覆盖有没有传到 spawn 只能
 * 在子进程里看。这里把 process.env 原样塞进 initialize 的 agentInfo，
 * 父进程用 client.agentInfo.env 就能断言；pid 用来确认 restart() 真换了进程。
 */
import { stdin, stdout, env, pid } from 'node:process'

let buffer = ''
function send(object) { stdout.write(JSON.stringify(object) + '\n') }

stdin.setEncoding('utf8')
stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (!message.method) continue
    const { id, method } = message

    if (method === 'initialize') {
      send({
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'fake-env-agent', version: '0.0.0', pid, env: { ...env } },
          agentCapabilities: { loadSession: true },
          authMethods: [],
        },
      })
      continue
    }
    if (method === 'session/new') {
      send({ jsonrpc: '2.0', id, result: { sessionId: 'fake-env-session-1', modes: { currentModeId: 'default', availableModes: [] }, configOptions: [] } })
      continue
    }
    if (method === 'session/load') {
      send({ jsonrpc: '2.0', id, result: { modes: { currentModeId: 'default', availableModes: [] }, configOptions: [] } })
      continue
    }
    if (method === 'session/prompt') {
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      continue
    }
    if (method === 'session/set_mode') {
      send({ jsonrpc: '2.0', id, result: {} })
      continue
    }
    // 永不回应的方法：给 restart() 造一个挂着的 pending，验证它会被 stop() 拒掉。
    if (method === 'test/hang') continue

    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } })
  }
})

// 真实 CLI 是常驻的，别因为 stdin 暂时没数据就退出。
process.stdin.resume()
