import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { HandoffStore, RemoteClaudeManager } from '../lib/manager.js'
import { RemoteClaudeSession } from '../lib/remote-session.js'

const config = { host: 'vps.test', username: 'test', idleSessionMs: 1800000, claudeModel: 'sonnet', claudePath: 'claude', remoteBaseDir: '.dsh-remote-claude', restrictedMode: true }
const ctx = { agents: { get: () => ({}) } }
const options = { sessionId: 'dsh-test', model: 'claude-code-agent', system: 'unchanged system' }
const key = JSON.stringify([options.sessionId, ''])
const message = (role, text) => ({ role, content: [{ type: 'text', text }] })
const first = message('user', 'first request')
const reply = message('assistant', 'a reply')
const second = message('user', 'second request')

async function run(manager, messages, overrides = {}) {
  for await (const _ of manager.stream({ ...options, messages, ...overrides })) { /* drain */ }
}

function fixture(t, { oldRunStatus = 0, agents = ctx.agents, attachments, beforeResult } = {}) {
  const host = { agents, attachments }
  const dir = mkdtempSync(join(tmpdir(), 'remote-claude-history-'))
  const file = join(dir, 'handoff.json')
  const launched = []
  const statusChecks = []
  const sent = []
  const sentContent = []
  const managers = []
  t.after(async () => {
    await Promise.all(managers.map(manager => manager.dispose()))
    rmSync(dir, { recursive: true, force: true })
  })
  function manager() {
    const handoffs = new HandoffStore(config, { file })
    const m = new RemoteClaudeManager(host, config, {
      handoffs,
      sweeper: { async run() {} },
      createSession(identity) {
        const ssh = {
          ready: true,
          async connect() {},
          async reverseForward() { return { remotePort: 1234 } },
          async exec(command, { input } = {}) {
            if (command === 'bash -s') {
              const encoded = input.match(/printf %s '([^']+)' \| base64 -d > "\$run_dir\/run.sh"/)[1]
              launched.push({ command: input, script: Buffer.from(encoded, 'base64').toString('utf8') })
            } else if (input) {
              const event = JSON.parse(input)
              if (event.type === 'user') {
                sentContent.push(event.message.content)
                sent.push(event.message.content[0].text)
              }
            } else if (command.includes('if test -L') && !command.includes('for attempt')) {
              statusChecks.push(command)
              return { code: oldRunStatus, stdout: '', stderr: '' }
            }
            return { code: 0, stdout: '', stderr: '' }
          },
          async openExec() {
            beforeResult?.()
            const output = new PassThrough()
            output.close = () => output.destroy()
            output.end(`${JSON.stringify({ type: 'result', subtype: 'success', result: 'a reply' })}\n`)
            return output
          },
          async dispose() {},
        }
        const gateway = { address: { port: 4321 }, token: 'local-test-token', async listen() {}, setTurnContext() {}, clearTurnContext() {}, async close() {} }
        return new RemoteClaudeSession(host, config, identity, { ssh, gateway })
      },
    })
    managers.push(m)
    return m
  }
  return { manager, launched, statusChecks, sent, sentContent }
}

test('ordinary append submits only the latest user text on the existing process', async t => {
  const f = fixture(t)
  const manager = f.manager()
  await run(manager, [first])
  await run(manager, [first, reply, second])
  assert.equal(f.launched.length, 1)
  assert.equal(f.sent[1], 'second request')
})

test('sends an image-only prompt and replays it only when the remote history is rebuilt', async t => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQt0AAAAASUVORK5CYII='
  const data = Buffer.from(png, 'base64')
  const ref = { attachmentId: 'stored-image', name: 'sample.png', mediaType: 'image/png', width: 1, height: 1, bytes: data.length }
  const image = { role: 'user', content: [{ type: 'image', attachment: ref }] }
  const sentImage = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }
  const f = fixture(t, { attachments: {
    async readImageRequest(attachment, target) {
      assert.deepEqual(attachment, ref)
      assert.equal(target.width, 1)
      assert.equal(target.height, 1)
      return { mediaType: ref.mediaType, data }
    },
  } })
  const manager = f.manager()
  await run(manager, [image])
  assert.deepEqual(f.sentContent[0], [sentImage])
  await run(manager, [image, reply, second])
  assert.deepEqual(f.sentContent[1], second.content)
  await run(manager, [image, reply, second, reply, first], { model: 'opus' })
  assert.deepEqual(f.sentContent[2].filter(block => block.type === 'image'), [sentImage])
  assert.equal(f.sentContent[2].at(-1).text, 'first request')
  assert.equal(f.launched.length, 2)
})

test('honors a DSH offload and rejects an unreadable current attachment before starting Claude', async t => {
  const ref = { attachmentId: 'missing-image', name: 'missing.png', mediaType: 'image/png' }
  const block = { type: 'image', attachment: ref }
  const f = fixture(t, { attachments: { async readImage() { throw Error('file missing') } } })
  const manager = f.manager()
  await assert.rejects(run(manager, [{ role: 'user', content: [block] }]), /无法发送图片「missing.png」/)
  assert.equal(f.launched.length, 0)
  await run(manager, [{ role: 'user', content: [{ ...block, offloaded: true }] }])
  assert.match(f.sent[0], /image: missing.png/)
})

test('native tool results survive adapter attachment projection and continue in the same Claude session', async t => {
  const firstUser = { ...first, id: 'first-user' }
  const firstReply = { ...reply, id: 'first-reply' }
  const secondUser = { ...second, id: 'second-user' }
  const thirdUser = { ...second, id: 'third-user' }
  const nativeTool = { role: 'tool', id: 'native-result', toolCallId: 'remote-claude-test',
    content: [{ type: 'image', attachment: { name: 'result.png' } }] }
  const projectedTool = { ...nativeTool, content: [{ type: 'text', text: '[image: result.png]' }] }
  let surface = [firstUser]
  const agents = { get: () => ({ session: { deriveMessages: () => [...surface] } }) }
  const f = fixture(t, { agents, beforeResult: () => { if (surface.length === 1) surface.push(nativeTool) } })
  const manager = f.manager()
  await run(manager, [firstUser])
  surface.push(firstReply, secondUser)
  await run(manager, [firstUser, projectedTool, firstReply, secondUser])
  assert.equal(f.launched.length, 1)
  assert.equal(f.sent[1], 'second request')
  const editedTool = { ...nativeTool, content: [{ type: 'text', text: 'edited result' }] }
  const secondReply = { ...reply, id: 'second-reply' }
  surface = [firstUser, editedTool, firstReply, secondUser, secondReply, thirdUser]
  await run(manager, surface)
  assert.equal(f.launched.length, 2)
})

test('a new Host restores the saved Claude UUID and uses the same remote project path', async t => {
  const f = fixture(t)
  const before = f.manager()
  await run(before, [first])
  const saved = before.handoffs.get(key)
  await before.dispose()
  await run(f.manager(), [first, reply, second])
  assert.equal(f.statusChecks.length, 1)
  assert.ok(f.statusChecks[0].includes(saved.runId))
  assert.ok(f.launched[1].script.includes(`--resume '${saved.claudeSessionId}'`))
  assert.doesNotMatch(f.launched[1].script, /--session-id/)
  assert.equal(f.sent[1], 'second request')
  const workDir = launch => launch.command.match(/work_dir=([^;]+);/)[1]
  assert.match(workDir(f.launched[0]), /workspaces\//)
  assert.equal(workDir(f.launched[0]), workDir(f.launched[1]))
})

test('a model change rebuilds history without duplicating the system prompt and shows a reminder', async t => {
  const f = fixture(t)
  const manager = f.manager()
  const system = message('system', 'authoritative system instructions')
  const developer = message('developer', 'developer instructions')
  await run(manager, [system, first], { system: undefined })
  await run(manager, [system, developer, first, reply, second], { model: 'opus', system: undefined })
  assert.equal(f.launched.length, 2)
  assert.match(f.launched[1].script, /--append-system-prompt-file/)
  assert.match(f.sent[1], /developer instructions[\s\S]*first request[\s\S]*a reply[\s\S]*second request/)
  assert.doesNotMatch(f.sent[1], /authoritative system instructions|\[SYSTEM\]/)
  const cache = manager.activityFor(options.sessionId).snapshot().cache
  assert.equal(cache.startReason, 'model')
  assert.deepEqual(cache.modelSwitch, { from: 'sonnet', to: 'opus' })
})

test('a live or uncertain previous run causes a fresh session and full replay before sending input', async t => {
  const f = fixture(t, { oldRunStatus: 1 })
  await run(f.manager(), [first])
  await run(f.manager(), [first, reply, second])
  assert.equal(f.statusChecks.length, 1)
  assert.doesNotMatch(f.statusChecks[0], /kill -TERM/)
  assert.doesNotMatch(f.launched[1].script, /--resume/)
  assert.match(f.sent[1], /first request[\s\S]*a reply[\s\S]*second request/)
})

test('regenerating the same last user message never appends to a completed remote turn', async t => {
  const f = fixture(t)
  const manager = f.manager()
  await run(manager, [first])
  await run(manager, [first])
  assert.equal(f.launched.length, 2)
  assert.doesNotMatch(f.launched[1].script, /--resume/)
})

test('an edited last reply or changed system prompt invalidates the saved handoff', async t => {
  for (const [messages, overrides] of [
    [[first, message('assistant', 'edited reply'), second], {}],
    [[first, reply, second], { system: 'different system' }],
  ]) {
    const f = fixture(t)
    const before = f.manager()
    await run(before, [first])
    await before.dispose()
    await run(f.manager(), messages, overrides)
    assert.equal(f.statusChecks.length, 0)
    assert.doesNotMatch(f.launched[1].script, /--resume/)
  }
})

test('an unfinished adapter stream invalidates its previous handoff', async t => {
  const f = fixture(t)
  const manager = f.manager()
  await run(manager, [first])
  assert.ok(manager.handoffs.get(key))
  const stream = manager.stream({ ...options, messages: [first, reply, second] })
  assert.equal((await stream.next()).done, false)
  await stream.return()
  assert.equal(f.manager().handoffs.get(key), undefined)
})
