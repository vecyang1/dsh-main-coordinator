/**
 * dsh-main-coordinator — browser half.
 *
 * Renders the coordinator's dispatch board ("线程看板") as a strip above the
 * composer (`conversation.input.dock`) — but only inside the Main Coordinator
 * session. It reads a small read-only snapshot from the host over the official
 * remote channel (`remote.mainCoordinator.board()`), polls while visible, and
 * groups rows into 进行中 / 已完成. Clicking a row opens that thread.
 *
 * The host owns all truth (relay + board.json); this file only renders it.
 * No React installation, CDN script or second app root is involved: the browser
 * module table supplies React.
 */
window.__ModuleLoader__.load({
  id: 'dsh-main-coordinator',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const LOCALE_NS = 'dsh-main-coordinator'
    const REMOTE_NAMESPACE = 'mainCoordinator'
    const REMOTE_NAMESPACE_KEY = `remote.${REMOTE_NAMESPACE}`
    const REMOTE_SERVICE_KEY = 'dsh-main-coordinatorBoard'
    const POLL_MS = 2500
    const FINISHED_LIMIT = 30

    const DICTIONARY = Object.freeze({
      zh: Object.freeze({
        'board.title': '线程看板',
        'board.running': '进行中 {n}',
        'board.finished': '已完成 {n}',
        'board.expand': '展开',
        'board.collapse': '收起',
        'board.section.running': '进行中',
        'board.section.finished': '已完成',
        'board.empty': '还没有派发任务。主协调线程派发第一条任务后，进度会显示在这里。',
        'board.empty.running': '没有正在进行的任务',
        'board.empty.finished': '还没有已结束的任务',
        'board.noTask': '（未记录任务说明）',
        'board.untitled': '（未命名线程）',
        'board.open': '打开线程',
        'board.ago.now': '刚刚',
        'board.ago.minutes': '{n} 分钟前',
        'board.ago.hours': '{n} 小时前',
        'board.ago.days': '{n} 天前',
        'board.stale': '刷新失败，显示的是上次结果',
        'board.loading': '正在加载任务…',
      }),
      en: Object.freeze({
        'board.title': 'Threads',
        'board.running': 'Running {n}',
        'board.finished': 'Done {n}',
        'board.expand': 'Expand',
        'board.collapse': 'Collapse',
        'board.section.running': 'Running',
        'board.section.finished': 'Done',
        'board.empty': 'No dispatched tasks yet. The board fills in as soon as the Main Coordinator dispatches its first task.',
        'board.empty.running': 'No task is running',
        'board.empty.finished': 'Nothing has finished yet',
        'board.noTask': '(no task instructions recorded)',
        'board.untitled': '(untitled thread)',
        'board.open': 'Open thread',
        'board.ago.now': 'just now',
        'board.ago.minutes': '{n} min ago',
        'board.ago.hours': '{n} h ago',
        'board.ago.days': '{n} d ago',
        'board.stale': 'Refresh failed; showing the last result',
        'board.loading': 'Loading tasks…',
      }),
    })

    /** Dispatch board methods mounted on the remote namespace (must match the host marker). */
    const BOARD_CONTRIBUTION = Object.freeze({
      package: 'dsh-main-coordinator',
      descriptors: Object.freeze([
        Object.freeze({
          id: 'dsh-main-coordinator:mainCoordinator/board',
          service: REMOTE_SERVICE_KEY,
          namespace: REMOTE_NAMESPACE,
          method: 'board',
          invocation: Object.freeze({ kind: 'direct' }),
          parameters: Object.freeze([]),
          result: Object.freeze({ mode: 'src-json' }),
        }),
      ]),
    })

    const STYLES = `
.dsh-mc-board {
  box-sizing: border-box;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px));
  max-width: var(--dsh-composer-card-max-width, 952px);
  margin: 0 auto 8px;
  padding: 8px 10px 6px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.22));
  border-radius: var(--dsw-radius-panel, 14px);
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.06));
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  line-height: 20px;
  text-align: left;
}
.dsh-mc-head {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 24px;
}
.dsh-mc-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
  white-space: nowrap;
}
.dsh-mc-count {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, inherit);
  white-space: nowrap;
}
.dsh-mc-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--dsw-alias-label-tertiary, #999);
  flex: none;
}
.dsh-mc-dot.run { background: var(--dsw-alias-state-business-primary, #4c8dff); }
.dsh-mc-dot.ok { background: var(--dsw-alias-state-success-primary, #2da44e); }
.dsh-mc-dot.bad { background: var(--dsw-alias-state-error-primary, #d1242f); }
.dsh-mc-spacer { flex: 1 1 auto; }
.dsh-mc-stale {
  font-size: 11px;
  color: var(--dsw-alias-state-error-primary, #d1242f);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.dsh-mc-toggle {
  flex: none;
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, inherit);
  font: inherit;
  font-size: 12px;
  line-height: 20px;
  padding: 2px 6px;
  border-radius: 6px;
  cursor: pointer;
}
.dsh-mc-toggle:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-mc-body {
  margin-top: 6px;
  padding-top: 4px;
  border-top: 1px solid var(--dsw-alias-border-l4, rgba(127, 127, 127, 0.12));
}
.dsh-mc-section {
  display: flex;
  align-items: center;
  gap: 5px;
  margin: 2px 4px 2px;
  font-size: 11px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, inherit);
  white-space: nowrap;
}
.dsh-mc-rows {
  display: flex;
  flex-direction: column;
  gap: 0;
}
.dsh-mc-scroll {
  max-height: 228px;
  overflow-y: auto;
}
.dsh-mc-row {
  display: flex;
  align-items: center;
  gap: 8px;
  box-sizing: border-box;
  width: 100%;
  padding: 5px 6px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dsh-mc-row:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12)); }
.dsh-mc-status {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  font-size: 11px;
  font-weight: 700;
  line-height: 14px;
  border-radius: 50%;
}
.dsh-mc-status.done { color: var(--dsw-alias-state-success-primary, #2da44e); }
.dsh-mc-status.failed { color: var(--dsw-alias-state-error-primary, #d1242f); }
.dsh-mc-spinner {
  box-sizing: border-box;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 1.5px solid var(--dsw-alias-state-business-primary, #4c8dff);
  border-right-color: transparent;
  animation: dsh-mc-spin 0.9s linear infinite;
}
@keyframes dsh-mc-spin { to { transform: rotate(360deg); } }
.dsh-mc-rowmain {
  display: flex;
  flex-direction: column;
  gap: 1px;
  flex: 1 1 auto;
  min-width: 0;
}
.dsh-mc-rowtitle {
  font-size: 13px;
  line-height: 19px;
  color: var(--dsw-alias-label-primary, inherit);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-mc-rowsub {
  font-size: 12px;
  line-height: 17px;
  color: var(--dsw-alias-label-tertiary, inherit);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-mc-rowwhere {
  flex: none;
  max-width: 110px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, inherit);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-mc-rowtime {
  flex: none;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, inherit);
  white-space: nowrap;
}
.dsh-mc-empty {
  padding: 4px 6px 8px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, inherit);
}
`

    /** @param {string} template @param {Record<string, unknown> | undefined} params */
    function format(template, params) {
      if (params === undefined || params === null) return template
      return template.replace(/\{(\w+)\}/g, (whole, key) => (key in params ? String(params[key]) : whole))
    }

    /** @param {unknown} t @param {string} key @param {Record<string, unknown>} [params] */
    function translate(t, key, params) {
      if (typeof t === 'function') {
        try {
          const value = t(key, params)
          if (typeof value === 'string' && value !== '' && value !== key) return value
        } catch {
          // fall through to the built-in Chinese dictionary
        }
      }
      const table = DICTIONARY.zh
      return format(table[key] ?? key, params)
    }

    /** @param {string} value */
    function oneLine(value) {
      return String(value ?? '').replace(/\s+/g, ' ').trim()
    }

    /**
     * @param {(key: string, params?: Record<string, unknown>) => string} t
     * @param {number} at
     * @param {number} now
     */
    function ageText(t, at, now) {
      if (!Number.isFinite(at) || at <= 0) return ''
      const diff = Math.max(0, now - at)
      if (diff < 60_000) return t('board.ago.now')
      if (diff < 3_600_000) return t('board.ago.minutes', { n: Math.floor(diff / 60_000) })
      if (diff < 86_400_000) return t('board.ago.hours', { n: Math.floor(diff / 3_600_000) })
      return t('board.ago.days', { n: Math.floor(diff / 86_400_000) })
    }

    /** @param {Array<any>} rows @param {(a: any) => number} timeOf */
    function newestFirst(rows, timeOf) {
      return [...rows].sort((a, b) => timeOf(b) - timeOf(a))
    }

    /**
     * The strip above the composer, shown only inside the coordinator session.
     * Props: `sessionId` comes from the session-scoped slot; the others are
     * injected by the registration below; `t` is the locale seat.
     */
    function ThreadBoard(props) {
      const {
        sessionId,
        t: translateFn,
        getRemoteState,
        subscribeRemoteState,
        callBoard,
        getSessions,
        openSession,
      } = props

      const t = useCallback((key, params) => translate(translateFn, key, params), [translateFn])

      const [expanded, setExpanded] = useState(true)
      const [remoteState, setRemoteState] = useState(() => (
        typeof getRemoteState === 'function' ? getRemoteState() : { ready: false, failure: 'remote-missing' }
      ))
      useEffect(() => {
        if (typeof subscribeRemoteState !== 'function') return undefined
        const sync = () => setRemoteState({ ...getRemoteState() })
        sync()
        return subscribeRemoteState(sync)
      }, [getRemoteState, subscribeRemoteState])

      const sessions = typeof getSessions === 'function' ? getSessions() : undefined
      const [snapshot, setSnapshot] = useState(() => sessions?.list?.getSnapshot?.() ?? { byId: {} })
      useEffect(() => {
        const list = sessions?.list
        if (list === undefined || list === null || typeof list.subscribe !== 'function') return undefined
        const sync = () => setSnapshot(list.getSnapshot())
        sync()
        return list.subscribe(sync)
      }, [sessions])

      const [data, setData] = useState(null)
      const [refreshFailed, setRefreshFailed] = useState(false)
      const aliveRef = useRef(true)
      useEffect(() => () => { aliveRef.current = false }, [])

      useEffect(() => {
        if (remoteState.ready !== true) return undefined
        let cancelled = false
        const run = async () => {
          if (cancelled || aliveRef.current === false) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          try {
            const value = await callBoard()
            if (cancelled) return
            setData(value)
            setRefreshFailed(false)
          } catch (error) {
            if (cancelled) return
            setRefreshFailed(true)
          }
        }
        void run()
        const timer = setInterval(run, POLL_MS)
        const onVisible = () => { if (document.visibilityState === 'visible') void run() }
        if (typeof window !== 'undefined') window.addEventListener('focus', run)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        return () => {
          cancelled = true
          clearInterval(timer)
          if (typeof window !== 'undefined') window.removeEventListener('focus', run)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [remoteState.ready, callBoard])

      const currentSessionId = sessionId ?? Object.keys(snapshot.byId ?? {}).find((id) => (snapshot.byId[id]?.retainedBy?.mainView ?? 0) > 0)
      const coordinatorId = data !== null && typeof data.coordinatorId === 'string' ? data.coordinatorId : ''
      if (data === null || coordinatorId === '' || coordinatorId !== currentSessionId) return null

      const tasks = Array.isArray(data.tasks) ? data.tasks : []
      const running = newestFirst(tasks.filter((task) => task.status === 'running'), (task) => task.dispatchedAt ?? 0)
      const finishedAll = newestFirst(
        tasks.filter((task) => task.status === 'done' || task.status === 'failed'),
        (task) => task.finishedAt ?? task.dispatchedAt ?? 0,
      )
      const doneCount = finishedAll.filter((task) => task.status === 'done').length
      const failedCount = finishedAll.length - doneCount
      const finished = finishedAll.slice(0, FINISHED_LIMIT)
      const now = Date.now()

      const renderRow = (task, kind) => {
        const live = snapshot.byId?.[task.sessionId]
        const title = oneLine((live && (live.displayTitle || live.title)) || task.title) || t('board.untitled')
        const sub = oneLine(kind === 'running' ? (task.task || t('board.noTask')) : (task.summary || task.task || ''))
        const at = kind === 'running' ? task.dispatchedAt : (task.finishedAt ?? task.dispatchedAt)
        const where = oneLine(task.workspaceTitle)
        return h('button', {
          key: task.messageId,
          type: 'button',
          className: 'dsh-mc-row',
          title: `${t('board.open')} · ${title}`,
          onClick: () => {
            try {
              if (typeof openSession === 'function') openSession(task.sessionId)
            } catch {
              // opening a missing/archived thread is not fatal to the board
            }
          },
        },
        kind === 'running'
          ? h('span', { className: 'dsh-mc-status', 'aria-hidden': true }, h('span', { className: 'dsh-mc-spinner' }))
          : h('span', { className: `dsh-mc-status ${task.status === 'done' ? 'done' : 'failed'}`, 'aria-hidden': true }, task.status === 'done' ? '✓' : '✕'),
        h('span', { className: 'dsh-mc-rowmain' },
          h('span', { className: 'dsh-mc-rowtitle' }, title),
          sub !== '' ? h('span', { className: 'dsh-mc-rowsub' }, sub) : null,
        ),
        where !== '' ? h('span', { className: 'dsh-mc-rowwhere' }, where) : null,
        h('span', { className: 'dsh-mc-rowtime' }, ageText(t, at, now)),
        )
      }

      return h('section', { className: 'dsh-mc-board', 'aria-label': t('board.title') },
        h('style', { key: 'dsh-mc-style' }, STYLES),
        h('div', { className: 'dsh-mc-head' },
          h('span', { className: 'dsh-mc-title' }, t('board.title')),
          h('span', { className: 'dsh-mc-count' },
            h('span', { className: 'dsh-mc-dot run', 'aria-hidden': true }),
            t('board.running', { n: running.length }),
          ),
          h('span', { className: 'dsh-mc-count' },
            h('span', { className: `dsh-mc-dot ${failedCount > 0 && doneCount === 0 ? 'bad' : 'ok'}`, 'aria-hidden': true }),
            t('board.finished', { n: finishedAll.length }),
          ),
          h('span', { className: 'dsh-mc-spacer' }),
          refreshFailed ? h('span', { className: 'dsh-mc-stale' }, t('board.stale')) : null,
          h('button', {
            type: 'button',
            className: 'dsh-mc-toggle',
            'aria-expanded': expanded ? 'true' : 'false',
            onClick: () => setExpanded((value) => !value),
          }, expanded ? t('board.collapse') : t('board.expand')),
        ),
        expanded
          ? h('div', { className: 'dsh-mc-body' },
            tasks.length === 0
              ? h('div', { className: 'dsh-mc-empty' }, t('board.empty'))
              : null,
            running.length > 0
              ? h('div', { key: 'running' },
                h('div', { className: 'dsh-mc-section' },
                  h('span', { className: 'dsh-mc-dot run', 'aria-hidden': true }),
                  t('board.section.running'),
                ),
                h('div', { className: 'dsh-mc-rows', role: 'list' }, running.slice(0, 12).map((task) => renderRow(task, 'running'))),
              )
              : null,
            finished.length > 0
              ? h('div', { key: 'finished' },
                h('div', { className: 'dsh-mc-section' },
                  h('span', { className: `dsh-mc-dot ${failedCount > 0 ? 'bad' : 'ok'}`, 'aria-hidden': true }),
                  t('board.section.finished'),
                  failedCount > 0 ? ` · ${failedCount} ${taskFailedLabel(t)}` : '',
                ),
                h('div', { className: 'dsh-mc-rows dsh-mc-scroll', role: 'list' }, finished.map((task) => renderRow(task, 'finished'))),
              )
              : null,
            tasks.length > 0 && running.length === 0 && finished.length === 0
              ? h('div', { className: 'dsh-mc-empty' }, t('board.empty'))
              : null,
          )
          : null,
      )
    }

    /** @param {(key: string, params?: Record<string, unknown>) => string} t */
    function taskFailedLabel(t) {
      // Not a separate dictionary key on purpose: the failure suffix is only an
      // inline qualifier after the finished count; both languages keep it short.
      const zh = t('board.finished', { n: 0 }).startsWith('已完成')
      return zh ? '未完成' : 'failed'
    }

    return {
      inject: ['slots', 'sessions', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(LOCALE_NS, DICTIONARY), 'dsh-main-coordinator 看板文案')

        let ready = false
        let failure = null
        const listeners = new Set()
        const notify = () => {
          for (const listener of listeners) {
            try { listener() } catch { /* a bad listener must not break the others */ }
          }
        }

        ctx.inject(['remote'], (scope) => {
          let alive = true
          const mount = async () => {
            try {
              const remote = scope.get('remote') ?? ctx.get('remote')
              if (remote === undefined || remote === null || typeof remote.$mount !== 'function') throw new Error('remote-missing')
              await remote.$mount(BOARD_CONTRIBUTION)
              if (!alive) return
              ready = true
              failure = null
            } catch (error) {
              if (!alive) return
              ready = false
              failure = error instanceof Error ? error.message : String(error)
            }
            notify()
          }
          void mount()
          return () => { alive = false }
        })

        const callBoard = async () => {
          const namespace = ctx.get(REMOTE_NAMESPACE_KEY)
          if (namespace === undefined || namespace === null || typeof namespace.board !== 'function') {
            throw new Error('namespace-missing')
          }
          const result = await namespace.board()
          if (result === null || typeof result !== 'object' || result.ok !== true) {
            throw new Error(typeof result?.error?.message === 'string' ? result.error.message : 'call-failed')
          }
          return result.value
        }

        const injected = () => ({
          getRemoteState: () => ({ ready, failure }),
          subscribeRemoteState: (listener) => {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
          },
          callBoard,
          getSessions: () => ctx.sessions,
          openSession: (targetSessionId) => {
            const uiWorkspace = ctx.get('uiWorkspace')
            if (uiWorkspace !== undefined && uiWorkspace !== null) uiWorkspace.openSession(targetSessionId)
          },
        })

        ctx.effect(() => ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'dsh-main-coordinator-board',
          order: 95,
          locale: LOCALE_NS,
          inject: injected,
        }, ThreadBoard)), 'dsh-main-coordinator 线程看板')
      },
    }
  },
})
