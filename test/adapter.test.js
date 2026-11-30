import assert from 'node:assert/strict'
import test from 'node:test'
import { RemoteClaudeAdapter } from '../lib/adapter.js'
import { effectiveSystemText, latestUserText, transcriptToText } from '../lib/util.js'

test('adapter emits canonical text, usage, and terminal finish ordering', async () => {
  const manager = {
    async *stream() {
      yield { type: 'text', text: 'hello' }
      yield { type: 'text', text: ' world' }
      yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }
    },
  }
  const adapter = new RemoteClaudeAdapter(manager, { claudeModel: 'sonnet' })
  const chunks = []
  for await (const chunk of adapter.stream({ provider: 'remote-claude', model: 'claude-code-agent', messages: [] })) chunks.push(chunk)
  assert.deepEqual(chunks.map((chunk) => chunk.type), ['block-start', 'text-delta', 'text-delta', 'block-end', 'usage', 'finish'])
  assert.deepEqual(chunks[3].block, { type: 'text', text: 'hello world' })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('advertises image input and resolves the context capacity of the exact selected route', async () => {
  const requested = []
  const manager = { async resolveContextWindow(model, fallback) {
    requested.push([model, fallback])
    return model === 'sonnet[1m]' ? fallback : undefined
  } }
  const adapter = new RemoteClaudeAdapter(manager, {
    claudeModel: 'sonnet[1m]',
    modelCatalog: JSON.stringify([{ id: 'sonnet[1m]', resolvedModel: 'claude-sonnet-4-6', contextWindow: 1_000_000 }]),
  })
  const route = await adapter.resolveModel('remote-claude', 'claude-code-agent')
  const pinned = await adapter.resolveModel('remote-claude', 'claude-sonnet-4-6')
  assert.deepEqual(route.context, { contextWindow: 1_000_000 })
  assert.deepEqual(route.inputModalities, ['text', 'image'])
  assert.equal(pinned.context, undefined)
  assert.deepEqual(requested, [['sonnet[1m]', 1_000_000], ['claude-sonnet-4-6', undefined]])
})

test('adapter rejects unsupported sampling options', async () => {
  const adapter = new RemoteClaudeAdapter({ async *stream() {} }, { claudeModel: 'sonnet' })
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream({ provider: 'remote-claude', model: 'sonnet', messages: [], temperature: 0 })) {}
  }, (error) => error.code === 'UNSUPPORTED_OPTION')
})

test('message projection separates effective system and latest user text', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'system rules' }] },
    { role: 'system', content: [{ type: 'text', text: 'extra rules' }] },
    { role: 'user', content: [{ type: 'text', text: 'first' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
    { role: 'user', content: [{ type: 'text', text: 'latest' }] },
  ]
  assert.equal(effectiveSystemText(messages), 'system rules\n\nextra rules')
  assert.equal(effectiveSystemText(messages, 'one-shot'), 'one-shot')
  assert.equal(latestUserText(messages), 'latest')
  assert.match(transcriptToText(messages), /\[ASSISTANT\]\nanswer/)
  assert.doesNotMatch(transcriptToText(messages), /system rules|extra rules|\[SYSTEM\]/)
})
