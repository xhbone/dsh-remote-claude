const SNAPSHOT_PATH = '/api/remote-claude/activity'
const MAX_REDIRECT_CHARS = 12000
const json = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })

/**
 * Local, zero-cost control surface for one DSH session: read what the remote
 * Claude session is doing right now, and pause, stop, or redirect it.
 * Reading the snapshot never sends input or consumes model quota.
 */
export function createActivityHandler(ctx, config, manager) {
  const pollMs = () => Number.isFinite(config.activityPollMs) ? config.activityPollMs : 1500
  return async (request) => {
    let url
    try {
      url = new URL(request.url)
    } catch {
      return json({ code: 'BAD_REQUEST' }, 400)
    }
    const queried = url.searchParams.get('sessionId')
    if (queried && (queried.length > 256 || !ctx.agents.get(queried))) return json({ code: 'SESSION_UNAVAILABLE' }, 404)
    if (!config.activityPanel && request.method === 'GET') return json({ available: false, reason: 'DISABLED' })
    if (request.method === 'GET') {
      if (!queried) return json({ code: 'SESSION_REQUIRED' }, 400)
      const activity = manager.activityFor(queried)
      if (!activity) return json({ available: false, sessionId: queried, pollMs: pollMs() })
      return json({
        available: true,
        sessionId: queried,
        pollMs: pollMs(),
        activity: activity.snapshot(),
        redirectTurnId: manager.redirectTurnIdFor?.(queried),
        usage: manager.ledger?.get(queried) ?? null,
        rateLimit: manager.ledger?.latestRateLimit?.() ?? null,
      })
    }
    if (request.method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED' }, 405)
    let body
    try {
      body = await request.json()
    } catch {
      return json({ code: 'BAD_REQUEST' }, 400)
    }
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
    if (!sessionId || sessionId.length > 256 || !ctx.agents.get(sessionId)) return json({ code: 'SESSION_UNAVAILABLE' }, 404)
    const action = body?.action
    try {
      if (action === 'redirect') {
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
          || typeof body.turnId !== 'string' || !body.turnId || body.turnId.length > 64
          || typeof body.text !== 'string' || !body.text.trim() || body.text.length > MAX_REDIRECT_CHARS) {
          return json({ code: 'INVALID_REDIRECT' }, 400)
        }
        const outcome = await manager.redirect(sessionId, body.turnId, body.text)
        return json({ available: true, sessionId, ...outcome }, 202)
      }
      if (action === 'pause') return json({ available: true, sessionId, activity: await manager.pause(sessionId) })
      if (action === 'stop') return json({ available: true, sessionId, activity: await manager.stopSession(sessionId) })
      return json({ code: 'UNKNOWN_ACTION' }, 400)
    } catch (error) {
      if (error?.code === 'NOT_RUNNING' || error?.code === 'TURN_CHANGED') return json({ code: error.code }, 409)
      return json({ code: 'CONTROL_FAILED' }, 500)
    }
  }
}

export { SNAPSHOT_PATH }
