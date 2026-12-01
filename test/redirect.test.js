import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough, Readable } from 'node:stream'
import { createActivityHandler } from '../lib/control-api.js'
import { RemoteClaudeManager } from '../lib/manager.js'
import { RemoteClaudeSession } from '../lib/remote-session.js'

function fixture(t) {
  const calls = []
  const queue = [{ id: 'previously-queued' }]
  const agent = {
    status: 'running',
    model: { current: () => ({ provider: 'remote-claude' }) },
    inbox: { prepend(target, message) { calls.push(target); queue.unshift(message) } },
  }
  const ctx = { agents: { get: id => id === 'session-1' ? agent : undefined } }
  const config = { activityPanel: true, idleSessionMs: 1800000 }
  const manager = new RemoteClaudeManager(ctx, config, { handoffs: new Map() })
  const session = {
    redirectTurnId: 'turn-1',
    activity: { snapshot: () => ({ state: 'thinking' }) },
    async pause() { calls.push('interrupt'); return true },
    async dispose() {},
  }
  const key = JSON.stringify(['session-1', ''])
  manager.sessions.set(key, session)
  manager.active.add(key)
  t.after(() => manager.dispose())
  const handler = createActivityHandler(ctx, config, manager)
  const url = 'http://localhost/api/remote-claude/activity'
  return {
    manager, agent, session, queue, calls,
    get: () => handler(new Request(url + '?sessionId=session-1')),
    post: (body, mime = 'application/json') => handler(new Request(url, {
      method: 'POST', headers: { 'content-type': mime }, body: JSON.stringify(body),
    })),
  }
}

const request = { action: 'redirect', sessionId: 'session-1', turnId: 'turn-1', text: '改为只读检查' }

test('admit the correction at the head of the native queue before interrupting once', async t => {
  const f = fixture(t)
  assert.equal((await (await f.get()).json()).redirectTurnId, 'turn-1')
  const [accepted, duplicate] = await Promise.all([f.post(request), f.post(request)])
  assert.equal(accepted.status, 202)
  assert.deepEqual(await accepted.json(), { available: true, sessionId: 'session-1', interruptRequested: true })
  assert.equal(duplicate.status, 409)
  assert.deepEqual(await duplicate.json(), { code: 'TURN_CHANGED' })
  assert.deepEqual(f.calls, ['next-turn', 'interrupt'])
  assert.ok(f.queue[0].id)
  assert.equal(f.queue[0].role, 'user')
  assert.deepEqual(f.queue[0].content, [{ type: 'text', text: request.text }])
  assert.deepEqual(f.queue[0].source, { kind: 'user' })
  assert.equal(f.queue[1].id, 'previously-queued')
  assert.equal((await (await f.get()).json()).redirectTurnId, undefined)
})

test('stale and invalid correction submissions leave the live turn and queue alone', async t => {
  const f = fixture(t)
  assert.equal((await f.post({ ...request, turnId: 'old-turn' })).status, 409)
  assert.equal((await f.post({ ...request, text: '  ' })).status, 400)
  assert.equal((await f.post({ ...request, text: 'a'.repeat(12001) })).status, 400)
  assert.equal((await f.post(request, 'text/plain')).status, 400)
  f.agent.model.current = () => ({ provider: 'another-provider' })
  assert.equal((await f.post(request)).status, 409)
  assert.equal(f.queue.length, 1)
  assert.deepEqual(f.calls, [])
})

test('a failed native queue write leaves the current turn running and permits retry', async t => {
  const f = fixture(t)
  const prepend = f.agent.inbox.prepend
  f.agent.inbox.prepend = () => { throw new Error('storage error') }
  assert.equal((await f.post(request)).status, 500)
  assert.deepEqual(f.calls, [])
  f.agent.inbox.prepend = prepend
  assert.equal((await f.post(request)).status, 202)
  assert.deepEqual(f.calls, ['next-turn', 'interrupt'])
})

test('failed interrupt delivery leaves the native correction queued exactly once', async t => {
  const f = fixture(t)
  f.session.pause = async () => false
  const response = await f.post(request)
  assert.equal(response.status, 202)
  assert.equal((await response.json()).interruptRequested, false)
  assert.equal((await f.post(request)).status, 409)
  assert.deepEqual(f.calls, ['next-turn'])
})

test('a confirmed interrupt drains before the correction goes to the original remote process', async t => {
  const queue = []
  const agent = {
    status: 'running',
    model: { current: () => ({ provider: 'remote-claude' }) },
    inbox: { prepend(_target, message) { queue.unshift(message) } },
  }
  const ctx = { agents: { get: () => agent } }
  const config = { claudeModel: 'sonnet', remoteBaseDir: '.remote-test', idleSessionMs: 1800000, pauseHint: '\n已暂停' }
  const writes = []
  const output = new PassThrough()
  output.close = () => output.destroy()
  const completion = Readable.from([JSON.stringify({ type: 'result', subtype: 'success', result: 'corrected' }) + '\n'])
  const interruptWrite = Promise.withResolvers()
  let launches = 0
  let attaches = 0
  const ssh = {
    ready: true,
    async connect() {},
    async reverseForward() { return { remotePort: 4321 } },
    async openExec() { return attaches++ === 0 ? output : completion },
    async exec(command, { input } = {}) {
      if (command === 'bash -s') launches++
      if (input?.startsWith('{')) {
        const message = JSON.parse(input)
        writes.push(message)
        if (message.request?.subtype === 'interrupt') {
          output.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution' }) + '\n')
          await interruptWrite.promise
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    async dispose() {},
  }
  const gateway = { address: { port: 4321 }, token: 'test', async listen() {}, setTurnContext() {}, clearTurnContext() {}, async close() {} }
  const manager = new RemoteClaudeManager(ctx, config, {
    createSession: identity => new RemoteClaudeSession(ctx, config, identity, { ssh, gateway }),
    handoffs: new Map(), sweeper: { async run() {} },
  })
  t.after(() => manager.dispose())
  const first = { role: 'user', content: [{ type: 'text', text: 'original' }] }
  const options = { sessionId: 'session-1', model: 'claude-code-agent', messages: [first] }
  output.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } } }) + '\n')
  const stream = manager.stream(options)
  assert.equal((await stream.next()).value.text, 'partial')
  const session = manager.sessionFor(options.sessionId)
  const originalRun = session.runId
  assert.equal(await session.pause('stale-turn'), false)
  const correction = manager.redirect(options.sessionId, session.redirectTurnId, 'change direction')
  assert.equal((await stream.next()).value.type, 'paused')
  const finished = stream.next()
  assert.equal(session.busy, true)
  interruptWrite.resolve()
  assert.deepEqual(await correction, { interruptRequested: true })
  assert.equal((await finished).done, true)
  const reply = { role: 'assistant', content: [{ type: 'text', text: 'partial\n已暂停' }] }
  const events = await Array.fromAsync(manager.stream({ ...options, messages: [first, reply, queue.shift()] }))
  assert.equal(events[0].text, 'corrected')
  assert.equal(launches, 1)
  assert.equal(manager.sessionFor(options.sessionId).runId, originalRun)
  assert.equal(writes.length, 3)
  assert.equal(writes[2].message.content[0].text, 'change direction')
})
