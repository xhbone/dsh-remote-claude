import { once } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const MCP_PREFIX = 'mcp__local_dsh__'
const MATCH_TIMEOUT_MS = 1500

// Claude's stream-json and MCP HTTP traffic travel over separate SSH channels.
// Match both sides before handing a real, authenticated call to the DSH loop.
export class NativeToolRelay {
  #pending = new Set()
  #ingress = new EventTarget()
  #active

  constructor(timeoutMs = MATCH_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs
  }

  async offer(call, args, signal) {
    signal.throwIfAborted()
    const entry = { call, args, accepted: Promise.withResolvers(), result: Promise.withResolvers(), claimed: false }
    void entry.result.promise.catch(() => {})
    this.#pending.add(entry)
    this.#ingress.dispatchEvent(new Event('offer'))
    const cancellation = new AbortController()
    const waitSignal = AbortSignal.any([signal, cancellation.signal])
    try {
      while (!entry.claimed) {
        const active = this.#active
        if (active) {
          // Claude may issue several requests in parallel. Give each one a
          // fresh matching window once the preceding native step has settled.
          await waitOrAbort(active.result.promise.catch(() => {}), waitSignal)
          continue
        }
        const claimed = await Promise.race([
          entry.accepted.promise,
          delay(this.timeoutMs * 2, false, { signal: waitSignal }),
        ])
        if (!claimed && !this.#active && !entry.claimed) return undefined
      }
      return await waitOrAbort(entry.result.promise, waitSignal)
    } finally {
      this.#pending.delete(entry)
      cancellation.abort()
    }
  }

  async take(name, input, signal) {
    if (!name.startsWith(MCP_PREFIX)) return undefined
    const toolName = name.slice(MCP_PREFIX.length)
    const cancellation = new AbortController()
    const waitSignal = AbortSignal.any([signal, cancellation.signal])
    const deadline = delay(this.timeoutMs, false, { signal: waitSignal })
    void deadline.catch(() => {})
    try {
      do {
        signal.throwIfAborted()
        const entry = [...this.#pending].find(entry => entry.call.name === toolName && isDeepStrictEqual(entry.args, input ?? {}))
        if (entry) {
          this.#pending.delete(entry)
          this.#active = entry
          entry.claimed = true
          entry.accepted.resolve(true)
          const clear = () => { if (this.#active === entry) this.#active = undefined }
          void entry.result.promise.then(clear, clear)
          return entry
        }
      } while (await Promise.race([once(this.#ingress, 'offer', { signal: waitSignal }).then(() => true), deadline]))
      return undefined
    } finally {
      cancellation.abort()
    }
  }
}

function waitOrAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
