// Client entry uses the same module-loader format as bundled Harness extensions.
window.__ModuleLoader__.load({
  id: '@local/dsh-remote-claude',
  factory: (require) => {
    const React = require('react')
    const { createElement: h, useEffect, useState } = React
    const DEFAULT_REF = 'DSH_REMOTE_CLAUDE_SSH_PASSWORD'
    const connectionFields = [
      ['host', 'VPS 地址'], ['port', 'SSH 端口', 'number'], ['username', 'SSH 用户'],
      ['knownHostFingerprint', '已核对的 SHA256 主机指纹'],
      ['claudePath', '远端 Claude 路径'],
      ['passwordRef', '密码凭据引用名'], ['privateKeyPath', '本机私钥路径（可选）'],
      ['agent', 'SSH agent socket（可选）'],
    ]
    const advancedFields = [
      ['remoteBaseDir', '远端运行目录', 'text'],
      ['idleSessionMs', '空闲回收（毫秒）', 'number'],
      ['connectTimeoutMs', 'SSH 连接超时（毫秒）', 'number'],
      ['turnIdleTimeoutMs', '无输出看门狗（毫秒，0 关闭）', 'number'],
      ['turnReconnectAttempts', '断线重连次数（0 关闭）', 'number'],
      ['auxiliaryModel', '标题/压缩辅助模型', 'text'],
      ['retentionDays', '已结束 run 的保留天数（0 关闭自动清理）', 'number'],
    ]
    const defaults = { host: '', port: 22, username: '', knownHostFingerprint: '',
      claudePath: 'claude', claudeModel: 'sonnet', reasoningEffort: 'default', customModels: '',
      passwordRef: DEFAULT_REF, privateKeyPath: '', agent: '',
      activityPanel: true, showThinking: true, showSubagentText: true, pauseHint: '', stopHint: '',
      pauseTimeoutMs: 8000, activityPollMs: 1500, cancelBehavior: 'stop',
      remoteBaseDir: '.dsh-remote-claude', idleSessionMs: 1800000, connectTimeoutMs: 20000,
      restrictedMode: true, auxiliaryModel: 'haiku', turnIdleTimeoutMs: 300000,
      allowRemoteWebTools: false, remoteBuiltinTools: 'none', turnReconnectAttempts: 5, retentionDays: 7 }
    const EFFORTS = ['default', 'low', 'medium', 'high', 'xhigh', 'max']
    const EFFORT_LABELS = { default: '默认（交给远端）', low: '低 low', medium: '中 medium', high: '高 high', xhigh: '极高 xhigh', max: '最大 max' }
    const inputStyle = { width: '100%', boxSizing: 'border-box', padding: '8px 10px', border: '1px solid var(--color-border, #ccc)', borderRadius: 6, color: 'inherit', background: 'transparent' }
    const cardStyle = { border: '1px solid var(--color-border, #ddd)', borderRadius: 8, padding: 12, display: 'grid', gap: 10 }
    const hintStyle = { margin: 0, opacity: 0.72, fontSize: 12 }

    function createConnectionApi(fetcher = fetch) {
      async function request(method, body) {
        const response = await fetcher('/api/remote-claude/connection', {
          method, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
          ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
        })
        const value = await response.json()
        if (!response.ok || !value.available || !Number.isSafeInteger(value.revision)) throw new Error(value.code || 'Connection unavailable')
        return value
      }
      return { read: () => request('GET'), save: (patch, password, revision) => request('POST', { patch, password, revision }) }
    }

    function createRuntimeApi(fetcher = fetch) {
      async function request(method, sessionId, action) {
        const query = new URLSearchParams()
        if (sessionId) query.set('sessionId', sessionId)
        if (action) query.set('action', action)
        const suffix = query.toString() ? `?${query}` : ''
        const response = await fetcher('/api/remote-claude/runtime' + suffix, {
          method, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        })
        const value = await response.json().catch(() => ({}))
        if (!response.ok) {
          const error = new Error(value.code || 'RuntimeUnavailable')
          error.code = value.code
          error.detail = value.message
          error.hint = value.hint
          error.checks = value.checks
          throw error
        }
        return value
      }
      return {
        read: (sessionId) => request('GET', sessionId),
        refresh: () => request('POST', undefined, 'refresh'),
        test: () => request('POST', undefined, 'test'),
        cleanup: () => request('POST', undefined, 'cleanup'),
      }
    }

    function createActivityApi(fetcher = fetch) {
      async function request(method, body, sessionId) {
        const query = new URLSearchParams()
        if (sessionId) query.set('sessionId', sessionId)
        const suffix = query.toString() ? `?${query}` : ''
        const response = await fetcher('/api/remote-claude/activity' + suffix, {
          method, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
          ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
        })
        const value = await response.json().catch(() => ({}))
        if (!response.ok) {
          const error = new Error(value.code || 'ActivityUnavailable')
          error.code = value.code
          throw error
        }
        return value
      }
      return {
        read: (sessionId) => request('GET', undefined, sessionId),
        pause: (sessionId) => request('POST', { sessionId, action: 'pause' }),
        stop: (sessionId) => request('POST', { sessionId, action: 'stop' }),
        redirect: (sessionId, turnId, text) => request('POST', { sessionId, action: 'redirect', turnId, text }),
      }
    }

    function durationText(ms) {
      if (typeof ms !== 'number' || ms < 0) return ''
      const total = Math.round(ms / 1000)
      if (total < 60) return `${total}s`
      const minutes = Math.floor(total / 60)
      if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, '0')}s`
      return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
    }

    function clockText(iso) {
      if (!iso) return ''
      const time = new Date(iso)
      return Number.isNaN(time.getTime()) ? '' : time.toLocaleTimeString('zh-CN', { hour12: false })
    }

    const STATE_COLORS = {
      idle: '#8a8a8a', preparing: '#2f6fd0', thinking: '#7a4fd6', streaming: '#2f8f4e',
      tool: '#c07a00', waiting: '#c05a00', pausing: '#c08600', paused: '#2f6fd0',
      stopped: '#8a8a8a', error: '#d33d3d',
    }

    const CACHE_START_LABELS = {
      new: '首次远端请求', model: '切换模型', effort: '思考强度变化', endpoint: '远端连接配置变化',
      history: 'DSH 历史或系统提示变化', replay: '重建远端会话', resume: '旧远端进程无法安全接续',
      ttl: '已观测的缓存 TTL 可能到期', unknown: '原因未上报',
    }

    function promptTokens(usage) {
      return (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    }

    function tokenText(tokens) {
      return tokens.toLocaleString('en-US')
    }

    function cacheHitText(usage) {
      if (!usage || typeof usage.cacheReadTokens !== 'number' || promptTokens(usage) <= 0) return ''
      return `整轮缓存命中 ${percentText(100 * usage.cacheReadTokens / promptTokens(usage))}`
    }

    function cacheWriteText(creation) {
      return [
        typeof creation?.fiveMinuteTokens === 'number' ? `5 分钟 ${creation.fiveMinuteTokens} tokens` : '',
        typeof creation?.oneHourTokens === 'number' ? `1 小时 ${creation.oneHourTokens} tokens` : '',
      ].filter(Boolean).join(' / ')
    }

    function CacheCountdown({ expiresAt }) {
      const [tick, setTick] = useState(0)
      const now = Date.now()
      const latest = Math.max(expiresAt.fiveMinuteTokens ?? 0, expiresAt.oneHourTokens ?? 0)
      useEffect(() => {
        const remaining = latest - Date.now()
        if (remaining <= 0) return undefined
        const timer = setTimeout(() => setTick(value => value + 1), Math.min(1000, remaining))
        return () => clearTimeout(timer)
      }, [latest, tick])
      const display = [['5 分钟', expiresAt.fiveMinuteTokens], ['1 小时', expiresAt.oneHourTokens]]
        .filter(([, time]) => Number.isFinite(time))
        .map(([label, time]) => `${label}缓存${time > now ? `预计剩余 ${durationText(time - now)}` : '预计已到期'}`)
      return h('span', { title: '根据观测到的请求开始和缓存写入估算。供应商未返回缓存到期时间。' }, display.join(' · '))
    }

    function ActivityStrip(props) {
      const sessionId = props.sessionId
      const [data, setData] = useState(null)
      const [expanded, setExpanded] = useState(false)
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState('')
      const [correction, setCorrection] = useState(null)
      useEffect(() => {
        if (!sessionId) return undefined
        let mounted = true
        let timer
        const tick = async () => {
          let delay = 1500
          try {
            const snapshot = await createActivityApi().read(sessionId)
            if (mounted) setData(snapshot)
            // The Host returns the configured poll interval; idle sessions back
            // off so a quiet strip does not poll every 1.5s forever.
            const base = Number.isFinite(snapshot?.pollMs) && snapshot.pollMs > 0 ? snapshot.pollMs : 1500
            const idle = !snapshot?.activity || snapshot.activity.state === 'idle' || snapshot.activity.state === 'stopped'
            delay = document.visibilityState === 'hidden'
              ? Math.max(6000, base * 4)
              : (idle ? Math.max(10000, base * 4) : Math.max(500, base))
          } catch (error) {
            if (mounted && error?.code === 'SESSION_UNAVAILABLE') setData({ available: false })
          }
          if (mounted) timer = setTimeout(tick, delay)
        }
        void tick()
        return () => { mounted = false; clearTimeout(timer) }
      }, [sessionId])
      if (!data?.available || data.sessionId !== sessionId || !data.activity) return null
      const activity = data.activity
      const color = STATE_COLORS[activity.state] || '#8a8a8a'
      const cost = typeof data.usage?.costUsd === 'number' ? data.usage.costUsd : activity.turn?.costUsd
      const paused = activity.state === 'paused' || activity.state === 'stopped'
      const canRedirect = Boolean(data.redirectTurnId)
      const staleCorrection = correction && correction.turnId !== data.redirectTurnId
      async function submitCorrection() {
        if (busy || !correction?.text.trim() || staleCorrection) return
        setBusy(true)
        setNote('')
        try {
          const result = await createActivityApi().redirect(sessionId, correction.turnId, correction.text)
          setCorrection(null)
          setData(previous => previous?.redirectTurnId === correction.turnId ? { ...previous, redirectTurnId: undefined } : previous)
          setNote(result.interruptRequested ? '新指令已排入队列，当前回合正在结束。' : '中断请求未确认，新指令已排队。')
        } catch (error) {
          setNote(error?.code === 'TURN_CHANGED'
            ? '原回合已结束或正在暂停，请在主输入框发送。'
            : '未收到发送确认，请先检查会话队列。')
        } finally { setBusy(false) }
      }
      async function control(action) {
        if (busy) return
        setBusy(true)
        setNote('')
        try {
          const snapshot = await createActivityApi()[action](sessionId)
          setData(snapshot)
        } catch (error) {
          setNote(error?.code === 'NOT_RUNNING' ? '远端没有正在进行的回合。' : '操作失败，请稍后重试。')
        } finally { setBusy(false) }
      }
      const entries = expanded && Array.isArray(activity.entries) ? activity.entries.slice(-6).reverse() : []
      // The ledger view nests counters under `totals`; older snapshots used the
      // flat shape, so accept both instead of rendering "undefined↑".
      const usage = data.usage?.totals ?? data.usage ?? null
      const turnUsage = data.usage?.lastMain ?? (data.usage?.last?.purpose ? null : data.usage?.last)
      const turnHit = cacheHitText(turnUsage?.usage)
      const contextWindow = activity.contextWindow
      const contextInput = activity.turn?.tokensIn
      const turnWrite = cacheWriteText(turnUsage?.cacheCreation)
      const cache = activity.cache
      const latestWrite = cacheWriteText(cache?.latestRequest?.creation)
      const coldReason = cache?.firstRequest?.coldReason
      const modelSwitch = cache?.modelSwitch
      const fiveHour = (data.rateLimit?.windows ?? []).find(window => window.id === 'five_hour')
      return h('div', { style: { display: 'grid', gap: 6, padding: '6px 2px', fontSize: 12, borderTop: '1px solid var(--color-border, #e4e4e4)' } },
        h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
          h('span', { style: { width: 8, height: 8, borderRadius: 4, background: color, flex: '0 0 auto' } }),
          h('span', { style: { fontWeight: 600 } }, activity.stateLabel || activity.state),
          activity.model ? h('span', { style: { opacity: 0.75 } }, activity.model) : null,
          contextWindow > 0 ? h('span', { style: { opacity: 0.75 }, title: '最后一次主请求的输入量与模型上下文上限' },
            contextInput > 0 ? `上下文 ${tokenText(contextInput)} / ${tokenText(contextWindow)} tokens` : `上下文上限 ${tokenText(contextWindow)} tokens`) : null,
          activity.effort && activity.effort !== 'default' ? h('span', { style: { opacity: 0.75 } }, `思考 ${activity.effort}`) : null,
          activity.elapsedMs ? h('span', { style: { opacity: 0.75 } }, `已用 ${durationText(activity.elapsedMs)}`) : null,
          typeof activity.silentMs === 'number' && activity.silentMs > 3000 ? h('span', { style: { opacity: 0.75 } }, `静默 ${durationText(activity.silentMs)}`) : null,
          activity.tool ? h('span', { style: { opacity: 0.75 } }, `工具 ${activity.tool.name || activity.tool}${activity.tool.argsPreview ? ` ${activity.tool.argsPreview}` : ''}`) : null,
          typeof usage?.inputTokens === 'number' ? h('span', { style: { opacity: 0.75 }, title: '会话累计输入含缓存读写' }, `${promptTokens(usage)}↑ ${usage.outputTokens ?? 0}↓`) : null,
          turnHit ? h('span', { style: { opacity: 0.75 }, title: '上一已结算主回合的缓存读 ÷ 全部提示词 token' }, turnHit) : null,
          fiveHour && typeof fiveHour.utilization === 'number'
            ? h('span', { style: { color: fiveHour.utilization >= 90 ? '#d33d3d' : 'inherit', fontWeight: fiveHour.utilization >= 90 ? 600 : 400, opacity: fiveHour.utilization >= 90 ? 1 : 0.75 } },
                `5h ${percentText(fiveHour.utilization)}`)
            : null,
          typeof cost === 'number' && cost > 0 ? h('span', { style: { opacity: 0.75 } }, `$${cost.toFixed(4)}`) : null,
          h('span', { style: { flex: 1 } }),
          canRedirect && !correction
            ? h('button', { type: 'button', disabled: busy, onClick: () => { setNote(''); setCorrection({ turnId: data.redirectTurnId, text: '' }) } }, '立即改方向')
            : null,
          busy || paused
            ? null
            : h('button', { type: 'button', onClick: () => control('pause'), style: { cursor: 'pointer', padding: '2px 10px', borderRadius: 12, border: '1px solid var(--color-border, #ccc)', background: 'transparent', color: 'inherit' } }, '暂停'),
          h('button', { type: 'button', onClick: () => setExpanded(value => !value), style: { cursor: 'pointer', padding: '2px 8px', borderRadius: 12, border: '1px solid var(--color-border, #ccc)', background: 'transparent', color: 'inherit' } }, expanded ? '收起' : '详情'),
          expanded
            ? h('button', { type: 'button', onClick: () => control('stop'), style: { cursor: 'pointer', padding: '2px 10px', borderRadius: 12, border: '1px solid var(--color-border, #ccc)', background: 'transparent', color: 'inherit' } }, '停止')
            : null),
        correction ? h('div', { style: { display: 'grid', gap: 6 } },
          h('textarea', { 'aria-label': '纠正指令', placeholder: '输入新的指令', rows: 3, maxLength: 12000,
            value: correction.text, disabled: busy, onChange: (event) => {
              const text = event.target.value
              setCorrection(previous => previous ? { ...previous, text } : previous)
            } }),
          staleCorrection ? h('span', null, '原回合已结束或正在暂停。可复制指令到主输入框。') : null,
          h('div', { style: { display: 'flex', gap: 8 } },
            h('button', { type: 'button', disabled: busy || staleCorrection || !correction.text.trim(), onClick: submitCorrection },
              busy ? '正在提交…' : '中断并发送'),
            h('button', { type: 'button', disabled: busy, onClick: () => setCorrection(null) }, '关闭'))) : null,
        modelSwitch ? h('p', { role: 'status', style: { margin: 0, color: '#c05a00' } },
          `模型已切换 ${modelSwitch.from} → ${modelSwitch.to}，首个请求可能需要重建缓存。`) : null,
        expanded && (coldReason || cache?.startReason || latestWrite || turnWrite || Object.keys(cache?.expiresAt ?? {}).length)
          ? h('div', { style: { display: 'grid', gap: 2, opacity: 0.82 } },
              coldReason ? h('span', null, `首个有缓存数据的请求未命中 · ${CACHE_START_LABELS[coldReason]}`) : null,
              !coldReason && cache?.startReason && cache.startReason !== 'model'
                ? h('span', null, `本轮远端上下文 · ${CACHE_START_LABELS[cache.startReason]}`) : null,
              turnWrite ? h('span', null, `整轮缓存写入 · ${turnWrite}`) : null,
              latestWrite ? h('span', null, `最近请求缓存写入 · ${latestWrite}`) : null,
              Object.keys(cache?.expiresAt ?? {}).length ? h(CacheCountdown, { expiresAt: cache.expiresAt }) : null)
          : null,
        paused ? h('p', { style: { margin: 0, opacity: 0.78 } }, activity.state === 'stopped'
          ? '远端进程已回收；发送任意消息会从 DSH 历史重建会话。'
          : '已暂停：发送任意消息即可继续，远端上下文仍保留。') : null,
        fiveHour && fiveHour.utilization >= 90
          ? h('p', { style: { margin: 0, color: '#d33d3d' } }, `5 小时窗口已用 ${percentText(fiveHour.utilization)}${fiveHour.resetsAt ? resetText(fiveHour.resetsAt) : ''}；接近上限时远端可能拒绝请求。`)
          : (data.rateLimit?.status === 'rejected'
              ? h('p', { style: { margin: 0, color: '#d33d3d' } }, '远端返回 rate_limit rejected：本窗口额度已耗尽，请稍后再试或切换账号。')
              : null),
        note ? h('p', { role: 'status', style: { margin: 0, color: '#c05a00' } }, note) : null,
        entries.length
          ? h('div', { style: { display: 'grid', gap: 2, opacity: 0.82 } }, entries.map((entry, index) =>
              h('div', { key: entry.id || `${entry.at}-${index}`, style: { display: 'flex', gap: 8, alignItems: 'baseline' } },
                h('span', { style: { opacity: 0.6, fontVariantNumeric: 'tabular-nums' } }, clockText(entry.at)),
                h('span', null, entry.label),
                entry.count > 1 ? h('span', { style: { opacity: 0.6 } }, `×${entry.count}`) : null)))
          : null)
    }

    function runtimeFailure(error) {
      if (error?.code === 'CONNECTION_CHANGED') return '刷新期间连接配置发生变化，请重新刷新。'
      if (error?.code === 'REFRESH_IN_PROGRESS') return '上一次刷新还在进行，请稍候。'
      if (error?.hint) return [error.detail, error.hint].filter(Boolean).join(' · ')
      if (error?.detail) return error.detail
      return '无法读取运行时信息，请确认 Host 插件已启用。'
    }

    function customModelTokens(value) {
      return String(value || '').split(',').join(' ').split(' ').filter(Boolean)
    }

    function percentText(value) {
      return typeof value === 'number' ? `${Math.round(value * 10) / 10}%` : '—'
    }

    function resetText(value) {
      if (!value) return ''
      const time = new Date(value)
      return Number.isNaN(time.getTime()) ? '' : ` · ${time.toLocaleString('zh-CN', { hour12: false })} 重置`
    }

    function tone(value) {
      if (typeof value !== 'number') return '#8a8a8a'
      if (value >= 90) return '#d33d3d'
      if (value >= 70) return '#d98600'
      return '#2f8f4e'
    }

    function quotaRows(account, rateLimit) {
      const windows = account?.windows?.length ? account.windows : rateLimit?.windows ?? []
      if (!windows.length) return null
      return windows.map(window => h('div', { key: window.id, style: { display: 'grid', gap: 4 } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13 } },
          h('span', null, window.label),
          h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, percentText(window.utilization))),
        h('div', { style: { height: 6, borderRadius: 3, background: 'var(--color-border, #e2e2e2)', overflow: 'hidden' } },
          h('div', { style: { width: `${Math.min(100, Math.max(0, window.utilization ?? 0))}%`, height: '100%', background: tone(window.utilization) } })),
        window.resetsAt ? h('p', { style: { ...hintStyle, margin: 0 } }, resetText(window.resetsAt).replace(' · ', '')) : null))
    }

    function ConnectionForm({ ctx, view }) {
      const [config, setConfig] = useState(defaults)
      const [revision, setRevision] = useState()
      const [password, setPassword] = useState('')
      const [busy, setBusy] = useState(false)
      const [ready, setReady] = useState(false)
      const [message, setMessage] = useState('正在读取连接配置…')
      const [models, setModels] = useState([])
      const [version, setVersion] = useState(null)
      const [account, setAccount] = useState(null)
      const [rateLimit, setRateLimit] = useState(null)
      const [aggregate, setAggregate] = useState(null)
      const [runtimeBusy, setRuntimeBusy] = useState(false)
      const [runtimeMessage, setRuntimeMessage] = useState('正在读取远端模型目录与额度…')
      const [manualModel, setManualModel] = useState(false)
      const [testBusy, setTestBusy] = useState(false)
      const [checks, setChecks] = useState(null)
      const [observedFingerprint, setObservedFingerprint] = useState(null)
      const [cleanupBusy, setCleanupBusy] = useState(false)
      const [cleanupMessage, setCleanupMessage] = useState('')

      useEffect(() => {
        let mounted = true
        Promise.resolve().then(() => createConnectionApi().read()).then((snapshot) => {
          if (!mounted) return
          // Only offer the default credential reference in password mode. With
          // key/agent auth an auto-filled ref would fail the exclusivity check.
          const keyAuth = Boolean(snapshot.value.privateKeyPath || snapshot.value.agent)
          const value = { ...defaults, ...snapshot.value, passwordRef: snapshot.value.passwordRef || (keyAuth ? '' : DEFAULT_REF) }
          setConfig(value)
          setRevision(snapshot.revision)
          setReady(snapshot.writable)
          setMessage(snapshot.writable ? '' : '当前配置只读。')
          setManualModel(!['sonnet', 'opus', 'haiku', 'fable'].includes(String(value.claudeModel || '')))
        }).catch(() => { if (mounted) setMessage('无法读取连接配置，请确认 Host 插件已启用后重试。') })
        Promise.resolve().then(() => createRuntimeApi().read()).then((snapshot) => {
          if (!mounted) return
          setModels(Array.isArray(snapshot.models) ? snapshot.models : [])
          setVersion(snapshot.version || null)
          setAccount(snapshot.account || null)
          setRateLimit(snapshot.rateLimit || null)
          setAggregate(snapshot.aggregate || null)
          setRuntimeMessage(snapshot.account?.available ? '' : '尚未刷新；点击「刷新模型与额度」从远端读取。')
        }).catch((error) => { if (mounted) setRuntimeMessage(runtimeFailure(error)) })
        return () => { mounted = false }
      }, [])

      if (view === 'summary') return '通过 SSH 连接 VPS Claude Code，支持模型目录、思考强度与账号额度。'

      const modelIds = models.map(row => row.id)
      const selected = models.find(row => row.id === config.claudeModel)
      const efforts = Array.isArray(selected?.efforts) ? selected.efforts : []
      const effortEnabled = efforts.length > 0
      const effortValue = EFFORTS.includes(config.reasoningEffort) ? config.reasoningEffort : 'default'
      const windows = quotaRows(account, rateLimit)

      function update(key, value) {
        setConfig(previous => ({ ...previous, [key]: value }))
      }

      async function refreshQuota() {
        if (runtimeBusy) return
        setRuntimeBusy(true)
        setRuntimeMessage('正在刷新远端模型目录与额度（不发送用户消息，不消耗额度）…')
        try {
          const snapshot = await createRuntimeApi().refresh()
          setModels(Array.isArray(snapshot.models) ? snapshot.models : [])
          setVersion(snapshot.version || null)
          setAccount(snapshot.account || null)
          setRateLimit(snapshot.rateLimit || null)
          setAggregate(snapshot.aggregate || null)
          setRuntimeMessage(`已刷新 · Claude Code ${snapshot.version || '未知版本'} · ${snapshot.models?.length ?? 0} 个模型`)
        } catch (error) {
          setRuntimeMessage(runtimeFailure(error))
        } finally { setRuntimeBusy(false) }
      }

      async function runTest() {
        if (testBusy) return
        setTestBusy(true)
        setChecks(null)
        setObservedFingerprint(null)
        setRuntimeMessage('正在检查 SSH、端口转发、bash/setsid/GNU tail 与 Claude 控制通道…')
        try {
          const snapshot = await createRuntimeApi().test()
          setChecks(snapshot.checks ?? [])
          setObservedFingerprint(snapshot.observedFingerprint ?? null)
          setRuntimeMessage(snapshot.ok ? '连接检查全部通过。' : '连接检查发现问题，见下方逐项结果。')
          if (snapshot.models) setModels(Array.isArray(snapshot.models) ? snapshot.models : [])
          if (snapshot.version) setVersion(snapshot.version)
        } catch (error) {
          setChecks(Array.isArray(error.checks) ? error.checks : null)
          setObservedFingerprint(error.observedFingerprint ?? null)
          setRuntimeMessage([error.detail, error.hint].filter(Boolean).join(' · ') || runtimeFailure(error))
        } finally { setTestBusy(false) }
      }

      async function runCleanup() {
        if (cleanupBusy) return
        setCleanupBusy(true)
        setCleanupMessage('正在清理远端已结束的运行目录…')
        try {
          const result = await createRuntimeApi().cleanup()
          setCleanupMessage(`已删除 ${result.removed ?? 0} 个运行目录。仍在运行或状态未知的目录会保留。`)
        } catch (error) {
          setCleanupMessage([error.detail, error.hint].filter(Boolean).join(' · ') || '清理失败，请确认连接可用。')
        } finally { setCleanupBusy(false) }
      }

      async function save(event) {
        event.preventDefault()
        if (busy || !ready) return
        const ref = String(config.passwordRef || '').trim()
        const port = Number(config.port)
        const claudeModel = String(config.claudeModel || '').trim()
        if (!config.host.trim() || !config.username.trim() || !Number.isInteger(port) || port < 1 || port > 65535 ||
            !/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(config.knownHostFingerprint.trim())) {
          setMessage('请填写地址、用户、有效端口和已核对的 SHA256 主机指纹。'); return
        }
        if (ref && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) {
          setMessage('凭据引用名只能包含字母、数字和下划线，且不能以数字开头。'); return
        }
        if ((ref || password) && (config.privateKeyPath.trim() || config.agent.trim())) {
          setMessage('密码认证与私钥/SSH agent 互斥；使用密钥时请清空密码凭据引用名。'); return
        }
        if (password && !ref) { setMessage('请为密码填写凭据引用名。'); return }
        if (!claudeModel || /\s/.test(claudeModel)) { setMessage('请选择模型，或填写不含空白的完整模型 ID。'); return }
        if (!EFFORTS.includes(String(config.reasoningEffort || 'default'))) { setMessage('思考强度取值无效，请从列表中选择。'); return }
        const custom = customModelTokens(config.customModels)
        if (custom.length > 100) { setMessage('自定义模型 ID 最多 100 个。'); return }
        setBusy(true)
        setMessage('正在保存连接配置…')
        try {
          const patch = Object.fromEntries(connectionFields.map(([key]) => [key, key === 'port' ? port : String(config[key] ?? '').trim()]))
          Object.assign(patch, {
            claudeModel,
            reasoningEffort: effortEnabled ? effortValue : 'default',
            customModels: custom.join(' '),
            activityPanel: Boolean(config.activityPanel),
            showThinking: Boolean(config.showThinking),
            showSubagentText: Boolean(config.showSubagentText),
            pauseHint: String(config.pauseHint ?? '').trim(),
            stopHint: String(config.stopHint ?? '').trim(),
            pauseTimeoutMs: Number(config.pauseTimeoutMs) || 8000,
            activityPollMs: Number(config.activityPollMs) || 1500,
            cancelBehavior: String(config.cancelBehavior) === 'pause' ? 'pause' : 'stop',
            remoteBaseDir: String(config.remoteBaseDir ?? '').trim(),
            idleSessionMs: Number(config.idleSessionMs) || 1800000,
            connectTimeoutMs: Number(config.connectTimeoutMs) || 20000,
            turnIdleTimeoutMs: Number(config.turnIdleTimeoutMs) || 0,
            turnReconnectAttempts: Number(config.turnReconnectAttempts) || 0,
            auxiliaryModel: String(config.auxiliaryModel ?? '').trim(),
            restrictedMode: Boolean(config.restrictedMode),
            allowRemoteWebTools: String(config.remoteBuiltinTools) !== 'none',
            remoteBuiltinTools: ['none', 'web', 'all'].includes(String(config.remoteBuiltinTools)) ? String(config.remoteBuiltinTools) : 'none',
            retentionDays: Number(config.retentionDays) || 0,
          })
          const row = await createConnectionApi().save(patch, password, revision)
          setPassword('')
          setRevision(row.revision)
          setMessage('已保存。模型与思考强度在新建或重建远端会话时生效；额度可通过「刷新模型与额度」重新读取。')
        } catch {
          setMessage('保存失败：请检查凭据是否已填写、配置是否仍可写；若配置已被其他页面修改，请重新打开本页。')
        } finally { setPassword(''); setBusy(false) }
      }

      return h('form', { onSubmit: save, style: { maxWidth: 720, display: 'grid', gap: 14, padding: '16px 0' } },
        h('h3', { style: { margin: 0 } }, 'Remote Claude 连接设置'),
        h('p', { style: { margin: 0 } }, '密码只写入 DSH 凭据存储；此页面不会读取或显示已保存的密码。使用私钥时清空密码引用名。'),

        ...connectionFields.slice(0, 5).map(([key, label, type]) => h('label', { key, style: { display: 'grid', gap: 4 } }, label,
          h('input', { 'aria-label': label, type: type || 'text', value: config[key] ?? '', disabled: busy || !ready,
            autoComplete: 'off', style: inputStyle,
            onChange: (event) => update(key, event.target.value) }))),

        h('div', { style: cardStyle },
          h('strong', null, '模型与思考强度'),
          manualModel
            ? h('label', { style: { display: 'grid', gap: 4 } }, '模型 ID（完整 ID 或别名）',
              h('input', { 'aria-label': '模型 ID', value: config.claudeModel, disabled: busy || !ready, autoComplete: 'off', style: inputStyle,
                onChange: (event) => update('claudeModel', event.target.value) }))
            : h('label', { style: { display: 'grid', gap: 4 } }, '模型',
              h('select', { 'aria-label': '模型', value: config.claudeModel, disabled: busy || !ready || !models.length, style: inputStyle,
                onChange: (event) => update('claudeModel', event.target.value) },
                models.length === 0 ? [h('option', { key: 'none', value: '' }, '请先刷新模型目录')] : null,
                models.map(row => h('option', { key: row.id, value: row.id },
                  row.resolvedModel && row.resolvedModel !== row.id ? `${row.name} · ${row.resolvedModel}` : row.name)),
                modelIds.length && !modelIds.includes(config.claudeModel)
                  ? h('option', { key: 'current', value: config.claudeModel }, `当前值：${config.claudeModel}`) : null)),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 } },
            h('input', { type: 'checkbox', checked: manualModel, disabled: busy || !ready,
              onChange: (event) => setManualModel(event.target.checked) }),
            '手动输入模型 ID'),
          h('p', { style: hintStyle }, selected?.contextWindow > 0
            ? `模型上下文上限 ${tokenText(selected.contextWindow)} tokens`
            : '模型上下文上限待远端上报'),
          h('label', { style: { display: 'grid', gap: 4 } }, '思考强度（默认档位）',
            h('select', { 'aria-label': '思考强度', value: effortEnabled ? effortValue : 'default', disabled: busy || !ready || !effortEnabled, style: inputStyle,
              onChange: (event) => update('reasoningEffort', event.target.value) },
              ['default', ...efforts].filter((id, index, list) => list.indexOf(id) === index)
                .map(id => h('option', { key: id, value: id }, EFFORT_LABELS[id] || id)))),
          h('p', { style: hintStyle },
            effortEnabled
              ? '保存后以 --effort 传给远端 CLI；会话 composer 里的思考强度选择会覆盖此默认值。'
              : '该模型没有上报思考档位（可能是旧模型或尚未刷新目录）；保存时不会传 --effort。'),
          h('label', { style: { display: 'grid', gap: 4 } }, '额外模型 ID（可选，逗号或空格分隔）',
            h('input', { 'aria-label': '额外模型 ID', value: config.customModels ?? '', disabled: busy || !ready, autoComplete: 'off', style: inputStyle,
              onChange: (event) => update('customModels', event.target.value) }))),

        h('div', { style: cardStyle },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('strong', null, '账号额度'),
            h('span', { style: { ...hintStyle, fontSize: 12 } },
              [account?.subscriptionType ? `订阅 ${account.subscriptionType}` : null,
               version ? `Claude Code ${version}` : null,
               account?.updatedAt ? `读取于 ${new Date(account.updatedAt).toLocaleString('zh-CN', { hour12: false })}` : '未读取'].filter(Boolean).join(' · '))),
          windows ?? h('p', { style: hintStyle }, runtimeBusy ? '正在读取…' : '尚未读取账号额度。'),
          aggregate && aggregate.sessions
            ? h('p', { style: hintStyle }, `累计 ${aggregate.sessions} 个远端会话 / ${aggregate.turns} 轮 / 输入 ${promptTokens(aggregate.totals)} tokens（含缓存读写）/ 输出 ${aggregate.totals.outputTokens} tokens / 成本 $${(aggregate.costUsd || 0).toFixed(4)}`)
            : null,
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('button', { type: 'button', disabled: runtimeBusy || !ready, onClick: refreshQuota, style: { ...inputStyle, width: 'auto', cursor: 'pointer' } },
              runtimeBusy ? '正在刷新…' : '刷新模型与额度'),
            h('span', { style: hintStyle }, '刷新使用已保存的连接配置；只发只读控制请求，不发送用户消息。')),
          runtimeMessage ? h('p', { role: 'status', style: { margin: 0, overflowWrap: 'anywhere' } }, runtimeMessage) : null),

        h('div', { style: cardStyle },
          h('strong', null, '活动面板与暂停'),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 } },
            h('input', { type: 'checkbox', checked: Boolean(config.activityPanel), disabled: busy || !ready,
              onChange: (event) => update('activityPanel', event.target.checked) }),
            '在输入框下方显示远端活动面板（状态、耗时、活动流、暂停/停止）'),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 } },
            h('input', { type: 'checkbox', checked: Boolean(config.showThinking), disabled: busy || !ready,
              onChange: (event) => update('showThinking', event.target.checked) }),
            '把远端思考过程一起流式显示'),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 } },
            h('input', { type: 'checkbox', checked: Boolean(config.showSubagentText), disabled: busy || !ready,
              onChange: (event) => update('showSubagentText', event.target.checked) }),
            '把 Claude Code 子代理的输出以引用块显示在主回复里'),
          h('label', { style: { display: 'grid', gap: 4 } }, 'DSH 侧取消一次回复',
            h('select', { 'aria-label': '取消行为', value: String(config.cancelBehavior || 'stop'), disabled: busy || !ready, style: inputStyle,
              onChange: (event) => update('cancelBehavior', event.target.value) },
              h('option', { value: 'stop' }, '停止 stop（回收远端进程，下次从压缩历史重建）'),
              h('option', { value: 'pause' }, '暂停 pause（发送 interrupt，确认后保留远端进程）'))),
          h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 } },
            h('label', { style: { display: 'grid', gap: 4 } }, '暂停确认超时（毫秒）',
              h('input', { 'aria-label': '暂停超时', type: 'number', min: 500, max: 60000, value: config.pauseTimeoutMs ?? 8000, disabled: busy || !ready, style: inputStyle,
                onChange: (event) => update('pauseTimeoutMs', event.target.value) })),
            h('label', { style: { display: 'grid', gap: 4 } }, '面板轮询间隔（毫秒）',
              h('input', { 'aria-label': '轮询间隔', type: 'number', min: 500, max: 60000, value: config.activityPollMs ?? 1500, disabled: busy || !ready, style: inputStyle,
                onChange: (event) => update('activityPollMs', event.target.value) }))),
          h('label', { style: { display: 'grid', gap: 4 } }, '暂停提示（留空用默认文案）',
            h('input', { 'aria-label': '暂停提示', value: config.pauseHint ?? '', disabled: busy || !ready, autoComplete: 'off', style: inputStyle,
              onChange: (event) => update('pauseHint', event.target.value) })),
          h('label', { style: { display: 'grid', gap: 4 } }, '停止提示（留空用默认文案）',
            h('input', { 'aria-label': '停止提示', value: config.stopHint ?? '', disabled: busy || !ready, autoComplete: 'off', style: inputStyle,
              onChange: (event) => update('stopHint', event.target.value) })),
          h('p', { style: hintStyle }, '「停止」会回收远端进程，下一条消息从 DSH 历史重建。「暂停」确认后会保留远端进程，续接前会检查 DSH 是否保留了本轮回复。'),
          h('p', { style: hintStyle }, '面板轮询与暂停/停止都只走本机 HTTP 和 interrupt 控制帧，不发送用户消息，不消耗额度。')),

        h('div', { style: cardStyle },
          h('strong', null, '远端运行环境'),
          ...advancedFields.map(([key, label, type]) => h('label', { key, style: { display: 'grid', gap: 4 } }, label,
            h('input', { 'aria-label': label, type: type || 'text', value: config[key] ?? '', disabled: busy || !ready,
              autoComplete: 'off', style: inputStyle,
              onChange: (event) => update(key, event.target.value) }))),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 } },
            h('input', { type: 'checkbox', checked: Boolean(config.restrictedMode), disabled: busy || !ready,
              onChange: (event) => update('restrictedMode', event.target.checked) }),
            '限制模式（给远端 CLI 传 --restricted；与内建工具开关相互独立）'),
          h('label', { style: { display: 'grid', gap: 4, fontSize: 13 } }, '远端内建工具',
            h('select', { value: config.remoteBuiltinTools ?? 'none', disabled: busy || !ready, style: inputStyle,
              onChange: (event) => update('remoteBuiltinTools', event.target.value) },
              h('option', { value: 'none' }, '全关（默认，最安全）'),
              h('option', { value: 'web' }, '只放行 WebSearch/WebFetch'),
              h('option', { value: 'all' }, '放行 Claude Code 默认内建工具（Read/Edit/Bash/skills/hooks，风险更高）'))),
          h('p', { style: hintStyle }, '辅助模型只用于 DSH 的标题/压缩等 purpose，默认 haiku，避免与主对话争用同一份额度。'),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('button', { type: 'button', disabled: testBusy || busy || !ready, onClick: runTest, style: { ...inputStyle, width: 'auto', cursor: 'pointer' } },
              testBusy ? '正在检查…' : '测试连接'),
            h('button', { type: 'button', disabled: cleanupBusy || !ready, onClick: runCleanup, style: { ...inputStyle, width: 'auto', cursor: 'pointer' } },
              cleanupBusy ? '正在清理…' : '清理远端运行目录')),
          cleanupMessage ? h('p', { role: 'status', style: { margin: 0, overflowWrap: 'anywhere' } }, cleanupMessage) : null,
          checks
            ? h('div', { style: { display: 'grid', gap: 4 } }, checks.map(check =>
                h('div', { key: check.id, style: { display: 'grid', gap: 2, fontSize: 12 } },
                  h('span', { style: { color: check.ok ? '#2f8f4e' : '#d33d3d' } },
                    `${check.ok ? '通过' : '失败'} · ${check.id}${check.code ? ` (${check.code})` : ''}${check.message ? ` — ${String(check.message).slice(0, 200)}` : ''}`),
                  !check.ok && check.hint ? h('span', { style: { opacity: 0.75 } }, check.hint) : null)))
            : null,
          observedFingerprint
            ? h('div', { style: { display: 'grid', gap: 4 } },
                h('p', { style: hintStyle }, `远端主机指纹：${observedFingerprint}`),
                h('button', { type: 'button', style: { ...inputStyle, width: 'auto', cursor: 'pointer' },
                  onClick: () => { update('knownHostFingerprint', observedFingerprint); setMessage('已把观察到的指纹填入上方；核对无误后点击「保存 Remote Claude 连接」才会生效。') } },
                  '使用此指纹'))
            : null),

        ...connectionFields.slice(5).map(([key, label, type]) => h('label', { key, style: { display: 'grid', gap: 4 } }, label,
          h('input', { 'aria-label': label, type: type || 'text', value: config[key] ?? '', disabled: busy || !ready,
            autoComplete: 'off', style: inputStyle,
            onChange: (event) => update(key, event.target.value) }))),

        h('label', { style: { display: 'grid', gap: 4 } }, 'SSH 密码（留空保留已保存的凭据）',
          h('input', { 'aria-label': 'SSH 密码', type: 'password', autoComplete: 'new-password', value: password,
            disabled: busy || !ready, style: inputStyle, onChange: (event) => setPassword(event.target.value) })),
        h('button', { type: 'submit', disabled: busy || !ready, style: { ...inputStyle, cursor: 'pointer', width: 'auto', justifySelf: 'start' } }, busy ? '正在保存…' : '保存 Remote Claude 连接'),
        h('p', { role: 'status', style: { margin: 0, overflowWrap: 'anywhere' } }, message))
    }

    return {
      createConnectionApi,
      createRuntimeApi,
      createActivityApi,
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register(
          { name: 'plugins.bundle.config', key: '@local/dsh-remote-claude' },
          (props) => h(ConnectionForm, { ...props, ctx })))
        // Ambient status strip below the composer: local polling, zero remote cost.
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register(
          { name: 'conversation.composer.dock', id: 'remote-claude-activity', order: 5 },
          (props) => h(ActivityStrip, { ...props, key: props.sessionId })))
      },
    }
  },
})
