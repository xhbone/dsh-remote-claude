import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { toolLogOf } from './mcp-gateway.js'
import { NativeToolRelay } from './native-tool-relay.js'
import { pauseHint, unsupportedOption } from './util.js'
import { catalogModels, reasoningInfo, validModelId } from './model-catalog.js'

const PROVIDER = 'remote-claude'

export class RemoteClaudeAdapter extends LlmAdapter {
  continuations = new Map()

  async #openStream(options) {
    const ctx = this.manager.ctx
    const agent = options.sessionId && !options.purpose ? ctx?.agents?.get(options.sessionId) : undefined
    const position = toolLogOf(agent)
    // Older tool runtimes keep the existing direct MCP execution path.
    if (!position || !options.signal || typeof ctx.on !== 'function' || typeof ctx.tools?.resolve !== 'function'
      || typeof ctx.tools?.selectExecutor !== 'function') {
      return { iterator: this.manager.stream(options)[Symbol.asyncIterator]() }
    }

    const key = options.sessionId
    const userId = options.messages?.findLast(message => message.role === 'user' && message.source?.kind === 'user')?.id
    const previous = this.continuations.get(key)
    if (previous) {
      if (position.turn !== previous.turn || position.step !== previous.step + 1 || !previous.pending) {
        throw new Error('The preceding Remote Claude step has not finished')
      }
      if (userId && userId !== previous.userId) {
        // A new user instruction admitted between steps must reach Claude. The
        // new run replays the just-committed text and tool result before it.
        await previous.close()
      } else {
        const entry = previous.pending
        previous.pending = undefined
        previous.step = position.step
        // Read the native result rather than executing the same MCP request twice.
        const message = agent.session?.deriveMessages?.().findLast(message =>
          message.role === 'tool' && message.toolCallId === entry.call.id)
        if (message) entry.result.resolve(message)
        else entry.result.reject(new Error('DSH did not commit a result for the Remote Claude tool'))
        return previous
      }
    }

    const state = {
      ...position,
      userId,
      iterator: this.manager.stream({ ...options, toolRelay: new NativeToolRelay() })[Symbol.asyncIterator](),
      close: async () => {
        if (this.continuations.get(key) !== state) return
        this.continuations.delete(key)
        state.unsubscribe?.()
        state.pending?.result.reject(new Error('The DSH turn ended before the Remote Claude tool could continue'))
        state.pending = undefined
        await state.iterator.return()
      },
    }
    state.unsubscribe = ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'turn/end' && event.data.turn === state.turn) {
        void state.close().catch(() => {})
      }
    })
    this.continuations.set(key, state)
    return state
  }
  constructor(manager, config) {
    super()
    this.manager = manager
    this.config = config
  }

  providerInfo(provider) {
    return { id: provider, name: 'Remote Claude' }
  }

  async listModels() {
    const models = catalogModels(this.config)
    const configured = models.find(row => row.id === this.config.claudeModel)
    return [
      modelInfo('claude-code-agent', `Claude Code Agent (${configured?.resolvedModel || this.config.claudeModel})`, '使用插件默认模型。', this.manager.contextWindowFor?.(this.config.claudeModel, configured?.contextWindow) ?? configured?.contextWindow),
      ...models.map(row => modelInfo(row.id, row.resolvedModel && row.id !== row.resolvedModel ? `${row.name} · ${row.resolvedModel}` : row.name, `模型 ID ${row.id}`, this.manager.contextWindowFor?.(row.id, row.contextWindow) ?? row.contextWindow)),
    ]
  }

  async resolveModel(provider, model, signal) {
    if (!validModelId(model)) throw new Error('A valid Remote Claude model id is required')
    const listed = (await this.listModels()).find((item) => item.id === model)
    const actual = model === 'claude-code-agent' ? this.config.claudeModel : model
    const reasoning = reasoningInfo(this.config, actual)
    const known = catalogModels(this.config).find(row => row.id === actual)?.contextWindow
    const contextWindow = await this.manager.resolveContextWindow?.(actual, known, signal) ?? known
    return {
      ...(listed ?? modelInfo(model, model)),
      ...(contextWindow ? { context: { contextWindow } } : {}),
      ...(reasoning ? { reasoning } : {}),
    }
  }

  async *stream(options) {
    for (const key of ['temperature', 'maxTokens', 'stop']) {
      if (options[key] !== undefined) throw unsupportedOption(key)
    }
    let text = ''
    let usage
    let reasoningOpen = false
    let reasoningText = ''
    let paused = false
    let stopped = false
    const state = await this.#openStream(options)
    let handedOff = false
    try {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      // An explicit next() keeps the one remote turn alive across native steps.
      for (let next; !(next = await state.iterator.next()).done;) {
        const event = next.value
        if (event.type === 'text') {
          text += event.text
          yield { type: 'text-delta', index: 0, text: event.text }
        } else if (event.type === 'reasoning') {
          if (this.config.showThinking !== false) {
            if (!reasoningOpen) {
              reasoningOpen = true
              yield { type: 'block-start', index: 1, blockType: 'reasoning' }
            }
            reasoningText += event.text
            yield { type: 'reasoning-delta', index: 1, text: event.text }
          }
        } else if (event.type === 'usage') {
          usage = event.usage
        } else if (event.type === 'paused') {
          paused = true
        } else if (event.type === 'stopped') {
          stopped = true
        } else if (event.type === 'native-tool') {
          state.pending = event.entry
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          if (reasoningOpen) yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: reasoningText } }
          yield { type: 'block-end', index: 2, block: event.entry.call }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          handedOff = true
          return
        }
      }
      if (paused) {
        const hint = pauseHint(this.config)
        text += hint
        yield { type: 'text-delta', index: 0, text: hint }
      }
      if (stopped) {
        const hint = this.config.stopHint || '（已停止：远端进程已回收，下一条消息将从压缩历史重建）'
        text += hint
        yield { type: 'text-delta', index: 0, text: hint }
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      if (reasoningOpen) yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: reasoningText } }
      if (usage) yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      if (!handedOff) {
        if (state.close) await state.close()
        else await state.iterator.return?.()
      }
    }
  }
}

function modelInfo(id, name, description, contextWindow) {
  const details = [description, contextWindow && `上下文 ${contextWindow.toLocaleString('en-US')} tokens`].filter(Boolean)
  return {
    provider: PROVIDER,
    id,
    name,
    ...(details.length ? { description: details.join(' · ') } : {}),
    inputModalities: ['text', 'image'],
  }
}
