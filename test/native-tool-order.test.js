import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { BlockAssembler, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { RemoteClaudeAdapter } from '../lib/adapter.js'
import { McpGateway } from '../lib/mcp-gateway.js'
import { RemoteClaudeManager } from '../lib/manager.js'
import { NativeToolRelay } from '../lib/native-tool-relay.js'
import { RemoteClaudeSession } from '../lib/remote-session.js'

const config = { claudeModel: 'sonnet', remoteBaseDir: '.test', idleSessionMs: 1800000 }
const signal = () => new AbortController().signal
const textBlock = text => ({ type: 'text', text })
const user = text => createUserMessage({ source: { kind: 'user' }, content: [textBlock(text)] })
const toolBlock = (id, name, input) => ({ type: 'tool_use', id, name: 'mcp__local_dsh__' + name, input })

function fixture(t) {
  const handlers = new Set()
  const messages = [user('read two files')]
  const log = []
  const append = (type, data) => {
    const event = { type, data }
    log.push(event)
    if (data.message) messages.push(data.message)
    for (const handler of handlers) handler(agent.session, event)
  }
  const agent = { id: 's', phase: { kind: 'running', turn: 1, step: 1 }, session: { log, deriveMessages: () => messages.slice() } }
  const ctx = {
    agents: { get: () => agent },
    on(name, fn) {
      assert.equal(name, 'session/event')
      handlers.add(fn)
      return () => handlers.delete(fn)
    },
    tools: {
      resolve() { assert.fail('native host already selected the tools') },
      selectExecutor() {},
      execute() { assert.fail('gateway must not execute a relayed tool a second time') },
    },
  }
  const gateway = new McpGateway(ctx, { token: 'test-token' })
  const ready = Promise.withResolvers()
  const listen = gateway.listen.bind(gateway)
  gateway.listen = async () => {
    const address = await listen()
    ready.resolve(address)
    return address
  }
  const output = new PassThrough()
  output.close = () => output.destroy()
  const writes = []
  const ssh = {
    ready: true,
    async connect() {},
    async reverseForward() { return { remotePort: 4145 } },
    async openExec() { return output },
    async exec(_command, { input } = {}) {
      if (input?.startsWith('{')) writes.push(JSON.parse(input))
      return { code: 0, stdout: '', stderr: '' }
    },
    async dispose() {},
  }
  const manager = new RemoteClaudeManager(ctx, config, {
    createSession: identity => new RemoteClaudeSession(ctx, config, identity, { ssh, gateway }),
    handoffs: new Map(), sweeper: { async run() {} },
  })
  const adapter = new RemoteClaudeAdapter(manager, config)
  t.after(() => manager.dispose())
  const runSignal = signal()
  const tools = [{ name: 'read', parameters: { type: 'object' } }]
  const reply = blocks => createAssistantMessage({ content: blocks, source: { provider: 'remote-claude', model: 'sonnet' } })
  function step(number) {
    agent.phase.step = number
    append('step/start', { turn: 1, step: number })
    const options = { sessionId: 's', model: 'sonnet', messages: messages.slice(), tools, signal: runSignal }
    return (async () => {
      const assembler = new BlockAssembler()
      for await (const chunk of adapter.stream(options)) assembler.push(chunk)
      const blocks = assembler.blocks()
      append('assistant/message', { turn: 1, step: number, message: reply(blocks) })
      return { blocks, finish: assembler.finish.kind }
    })()
  }
  const wire = record => output.write(JSON.stringify(record) + '\n')
  const say = (id, content) => wire({ type: 'assistant', message: { id, content } })
  async function call(args) {
    const response = await fetch('http://127.0.0.1:' + gateway.address.port + '/mcp', {
      method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: args } }),
    })
    return response.json()
  }
  function finishTool(step, tool, value) {
    append('tool/call', { turn: 1, step, callId: tool.id })
    append('tool/result', { turn: 1, step, message: createToolResultMessage({ callId: tool.id, content: [textBlock(value)] }) })
    append('step/end', { turn: 1, step })
  }
  return { adapter, append, call, finishTool, handlers, log, manager, ready: ready.promise, say, step, wire, writes }
}

test('renders text, tool, text, tool, then final text in one Claude turn', { timeout: 6000 }, async t => {
  const f = fixture(t)
  const first = f.step(1)
  await f.ready
  const one = { path: 'a' }
  const rpcOne = f.call(one)
  f.say('m1', [textBlock('Before A'), toolBlock('call-a', 'read', one)])
  const a = await first
  const callA = a.blocks.find(block => block.type === 'tool-call')
  assert.equal(a.finish, 'tool-calls')
  assert.deepEqual(a.blocks.filter(block => block.type === 'text'), [textBlock('Before A')])
  f.finishTool(1, callA, 'A')

  const middle = f.step(2)
  assert.deepEqual((await rpcOne).result.content, [textBlock('A')])
  const two = { path: 'b' }
  f.say('m2', [textBlock('After A, before B'), toolBlock('call-b', 'read', two)])
  const rpcTwo = f.call(two)
  const b = await middle
  const callB = b.blocks.find(block => block.type === 'tool-call')
  assert.deepEqual(b.blocks.filter(block => block.type === 'text'), [textBlock('After A, before B')])
  assert.notEqual(callB.id, callA.id)
  f.finishTool(2, callB, 'B')

  const last = f.step(3)
  assert.deepEqual((await rpcTwo).result.content, [textBlock('B')])
  f.say('m3', [textBlock('After B')])
  f.wire({ type: 'result', subtype: 'success', result: 'After B' })
  assert.deepEqual(await last, { blocks: [textBlock('After B')], finish: 'stop' })
  assert.deepEqual(f.log.filter(event => event.data.message).map(event => event.data.message.content[0].text),
    ['Before A', 'A', 'After A, before B', 'B', 'After B'])
  assert.equal(f.writes.filter(event => event.type === 'user').length, 1)
  assert.equal(f.manager.active.size, 0)
  assert.equal(f.handlers.size, 0)
  assert.equal(f.manager.sessionFor('s').historyConfirmed.count, 6)
})

test('closing the host turn while waiting for a tool ends the pending remote request', { timeout: 6000 }, async t => {
  const f = fixture(t)
  const first = f.step(1)
  await f.ready
  const args = { path: 'a' }
  const rpc = f.call(args)
  f.say('m1', [textBlock('Before A'), toolBlock('call-a', 'read', args)])
  await first
  f.append('turn/end', { turn: 1 })
  assert.ok((await rpc).error)
  assert.equal(f.handlers.size, 0)
  assert.equal(f.adapter.continuations.size, 0)
})

test('a second parallel MCP request can wait through the first native approval', async () => {
  const relay = new NativeToolRelay(10)
  const callA = { id: 'a', name: 'read' }
  const callB = { id: 'b', name: 'read' }
  const argsA = { path: 'a' }
  const argsB = { path: 'b' }
  const runSignal = signal()
  const resultA = relay.offer(callA, argsA, runSignal)
  const resultB = relay.offer(callB, argsB, runSignal)
  const a = await relay.take('mcp__local_dsh__read', argsA, runSignal)
  assert.equal(a.call, callA)
  let settledB = false
  void resultB.then(() => { settledB = true })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(settledB, false)
  a.result.resolve('A')
  const b = await relay.take('mcp__local_dsh__read', argsB, runSignal)
  assert.equal(b.call, callB)
  b.result.resolve('B')
  assert.deepEqual(await Promise.all([resultA, resultB]), ['A', 'B'])
})
