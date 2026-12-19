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
    const BOARD_TAB_ID = 'dsh-main-coordinator'
    const BOARD_TAB_KIND = 'dsh-main-coordinator-board'

    const DICTIONARY = Object.freeze({
      zh: Object.freeze({
        'board.title': '线程看板',
        'board.running': '进行中 {n}',
        'board.finished': '已完成 {n}',
        'board.idle': '空闲 {n}',
        'board.expand': '展开',
        'board.collapse': '收起',
        'board.section.running': '进行中',
        'board.section.finished': '已完成',
        'board.section.idle': '空闲',
        'board.empty': '还没有可显示的线程。',
        'board.empty.running': '没有进行中的线程',
        'board.empty.finished': '还没有已完成的线程',
        'board.empty.idle': '没有空闲线程',
        'board.noTask': '（未记录任务说明）',
        'board.untitled': '（未命名线程）',
        'board.open': '打开线程',
        'board.ago.now': '刚刚',
        'board.ago.minutes': '{n} 分钟前',
        'board.ago.hours': '{n} 小时前',
        'board.ago.days': '{n} 天前',
        'board.stale': '刷新失败，显示的是上次结果',
        'board.loading': '正在加载任务…',
        'board.sidebar.open': '在侧栏打开',
        'board.sidebar.desc': '跨工作区查看进行中、已完成、空闲线程',
        'board.showMore': '显示更多（还有 {n} 条）',
      }),
      en: Object.freeze({
        'board.title': 'Threads',
        'board.running': 'Running {n}',
        'board.finished': 'Done {n}',
        'board.idle': 'Idle {n}',
        'board.expand': 'Expand',
        'board.collapse': 'Collapse',
        'board.section.running': 'Running',
        'board.section.finished': 'Done',
        'board.section.idle': 'Idle',
        'board.empty': 'No threads to show yet.',
        'board.empty.running': 'No thread is running',
        'board.empty.finished': 'No finished threads yet',
        'board.empty.idle': 'No idle threads',
        'board.noTask': '(no task instructions recorded)',
        'board.untitled': '(untitled thread)',
        'board.open': 'Open thread',
        'board.ago.now': 'just now',
        'board.ago.minutes': '{n} min ago',
        'board.ago.hours': '{n} h ago',
        'board.ago.days': '{n} d ago',
        'board.stale': 'Refresh failed; showing the last result',
        'board.loading': 'Loading tasks…',
        'board.sidebar.open': 'Open in sidebar',
        'board.sidebar.desc': 'Running, finished and idle threads across every workspace',
        'board.showMore': 'Show more ({n} left)',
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
        Object.freeze({
          id: 'dsh-main-coordinator:mainCoordinator/meta',
          service: REMOTE_SERVICE_KEY,
          namespace: REMOTE_NAMESPACE,
          method: 'meta',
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
  max-height: min(40vh, 360px);
  overflow-y: auto;
  overscroll-behavior: contain;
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
.dsh-mc-sectionbtn {
  appearance: none;
  border: 0;
  background: transparent;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 5px;
  width: calc(100% - 8px);
  margin: 2px 4px 2px;
  padding: 2px 4px;
  border-radius: 6px;
  font: inherit;
  font-size: 11px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, inherit);
  text-align: left;
  white-space: nowrap;
}
.dsh-mc-sectionbtn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12)); }
.dsh-mc-caret { flex: none; width: 10px; text-align: center; }
.dsh-mc-more {
  appearance: none;
  border: 0;
  background: transparent;
  cursor: pointer;
  margin: 2px 4px 6px;
  padding: 2px 6px;
  border-radius: 6px;
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, inherit);
  text-align: left;
}
.dsh-mc-more:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-mc-side {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 8px;
  height: 100%;
  overflow-y: auto;
  padding: 10px 12px;
  font-size: 13px;
  line-height: 20px;
  text-align: left;
}
.dsh-mc-sidehead {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 24px;
}
.dsh-mc-chips {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dsh-mc-chip {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.22));
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  border-radius: 999px;
  padding: 2px 10px;
  font: inherit;
  font-size: 12px;
  line-height: 20px;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-mc-chip.active {
  color: var(--dsw-alias-label-primary, inherit);
  border-color: var(--dsw-alias-state-business-primary, #4c8dff);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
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
.dsh-mc-status.idle { color: var(--dsw-alias-label-tertiary, #999); }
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

    /**
     * Shared feed for the dock board and the optional right-sidebar board:
     * remote readiness, the sessions snapshot, the coordinator identity probe
     * and the single-flight poll loop. The dock board only runs inside the
     * coordinator session; the sidebar board runs whenever the remote is ready.
     */
    function useBoardFeed(props, options) {
      const mode = options !== undefined && options !== null && options.mode === 'sidebar' ? 'sidebar' : 'dock'
      const { sessionId, getRemoteState, subscribeRemoteState, callBoard, callMeta, getSessions } = props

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

      const currentSessionId = sessionId ?? Object.keys(snapshot.byId ?? {})
        .find((id) => (snapshot.byId[id]?.retainedBy?.mainView ?? 0) > 0)

      // Cheap identity probe first: only the coordinator session ever polls the
      // full board from the dock; the sidebar board is session-independent.
      const [coordinatorId, setCoordinatorId] = useState('')
      useEffect(() => {
        if (mode !== 'dock') return undefined
        if (remoteState.ready !== true || currentSessionId === undefined) return undefined
        let cancelled = false
        const probe = async () => {
          try {
            const value = typeof callMeta === 'function' ? await callMeta() : null
            if (cancelled) return
            setCoordinatorId(value !== null && typeof value === 'object' && typeof value.coordinatorId === 'string'
              ? value.coordinatorId
              : '')
          } catch {
            if (!cancelled) setCoordinatorId('')
          }
        }
        void probe()
        return () => { cancelled = true }
      }, [mode, remoteState.ready, callMeta, currentSessionId])

      const [data, setData] = useState(null)
      const [refreshFailed, setRefreshFailed] = useState(false)
      const active = mode === 'sidebar'
        ? remoteState.ready === true
        : (remoteState.ready === true && coordinatorId !== '' && coordinatorId === currentSessionId)

      useEffect(() => {
        if (!active) return undefined
        let cancelled = false
        let timer = null
        let inFlight = false
        const schedule = () => {
          if (cancelled || timer !== null) return
          timer = setTimeout(() => { timer = null; void run() }, POLL_MS)
        }
        const run = async () => {
          if (cancelled || inFlight) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            schedule()
            return
          }
          inFlight = true
          try {
            const value = await callBoard()
            if (cancelled) return
            setData(value)
            setRefreshFailed(false)
          } catch {
            if (cancelled) return
            setRefreshFailed(true)
          } finally {
            inFlight = false
            if (!cancelled) schedule()
          }
        }
        const refreshNow = () => {
          if (cancelled || inFlight) return
          if (timer !== null) { clearTimeout(timer); timer = null }
          void run()
        }
        const onVisible = () => { if (document.visibilityState === 'visible') refreshNow() }
        void run()
        if (typeof window !== 'undefined') window.addEventListener('focus', refreshNow)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        return () => {
          cancelled = true
          if (timer !== null) clearTimeout(timer)
          if (typeof window !== 'undefined') window.removeEventListener('focus', refreshNow)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [active, callBoard])

      return { mode, remoteState, snapshot, currentSessionId, coordinatorId, data, refreshFailed, active }
    }

    /**
     * One thread row, shared by the dock board and the sidebar board.
     * @param {(key: string, params?: Record<string, unknown>) => string} t
     * @param {any} row
     * @param {Record<string, any>} byId
     * @param {number} now
     * @param {(sessionId: string) => void} openSession
     */
    function renderThreadRow(t, row, byId, now, openSession) {
      const live = byId?.[row.sessionId]
      const title = oneLine((live && (live.displayTitle || live.title)) || row.title) || t('board.untitled')
      const state = row.state
      const subRaw = state === 'running'
        ? (row.task || '')
        : state === 'done'
          ? (row.summary || row.task || '')
          : (row.task || '')
      const sub = oneLine(subRaw)
      const at = state === 'running'
        ? (row.dispatchedAt || row.updatedAt || 0)
        : (row.finishedAt || row.updatedAt || 0)
      const where = oneLine(row.workspaceTitle)
      return h('button', {
        key: row.sessionId,
        type: 'button',
        className: 'dsh-mc-row',
        title: `${t('board.open')} · ${title}`,
        onClick: () => {
          try {
            if (typeof openSession === 'function') openSession(row.sessionId)
          } catch {
            // opening a missing/archived thread is not fatal to the board
          }
        },
      },
      state === 'running'
        ? h('span', { className: 'dsh-mc-status', 'aria-hidden': true }, h('span', { className: 'dsh-mc-spinner' }))
        : state === 'done'
          ? h('span', { className: `dsh-mc-status ${row.failed === true ? 'failed' : 'done'}`, 'aria-hidden': true }, row.failed === true ? '✕' : '✓')
          : h('span', { className: 'dsh-mc-status idle', 'aria-hidden': true }, '·'),
      h('span', { className: 'dsh-mc-rowmain' },
        h('span', { className: 'dsh-mc-rowtitle' }, title),
        sub !== '' ? h('span', { className: 'dsh-mc-rowsub' }, sub) : null,
      ),
      where !== '' ? h('span', { className: 'dsh-mc-rowwhere' }, where) : null,
      h('span', { className: 'dsh-mc-rowtime' }, ageText(t, at, now)),
      )
    }

    /**
     * The strip above the composer, shown only inside the coordinator session.
     * It starts collapsed as one summary line; expanding it is capped in height
     * (the body scrolls) and each group shows a bounded page of rows.
     * Props: `sessionId` comes from the session-scoped slot; the others are
     * injected by the registration below; `t` is the locale seat.
     */
    function ThreadBoard(props) {
      const { t: translateFn, openSession, openSidebar } = props

      const t = useCallback((key, params) => translate(translateFn, key, params), [translateFn])
      const feed = useBoardFeed(props, { mode: 'dock' })
      const [expanded, setExpanded] = useState(false)
      const [limits, setLimits] = useState(() => ({ running: 10, finished: 5, idle: 3 }))
      const [openSections, setOpenSections] = useState(() => ({ running: true, finished: true, idle: false }))

      const data = feed.data
      const dataCoordinatorId = data !== null && typeof data.coordinatorId === 'string' ? data.coordinatorId : ''
      if (!feed.active || data === null || dataCoordinatorId !== feed.currentSessionId) return null

      const tasks = Array.isArray(data.tasks) ? data.tasks : []
      const rows = Array.isArray(data.threads) ? data.threads : deriveThreadsFromTasks(tasks)
      const byNewest = (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      const runningRows = rows.filter((row) => row.state === 'running').sort(byNewest)
      const doneRows = rows.filter((row) => row.state === 'done').sort(byNewest)
      const idleRows = rows.filter((row) => row.state === 'idle').sort(byNewest)
      const failedCount = doneRows.filter((row) => row.failed === true).length
      const now = Date.now()
      const byId = feed.snapshot.byId

      const section = (key, dotClass, label, list, extra) => {
        if (list.length === 0) return null
        const open = openSections[key] !== false
        const shown = open ? list.slice(0, limits[key]) : []
        const rest = list.length - shown.length
        return h('div', { key },
          h('button', {
            type: 'button',
            className: 'dsh-mc-sectionbtn',
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => setOpenSections((state) => ({ ...state, [key]: state[key] === false })),
          },
            h('span', { className: 'dsh-mc-caret', 'aria-hidden': true }, open ? '▾' : '▸'),
            h('span', { className: `dsh-mc-dot ${dotClass}`, 'aria-hidden': true }),
            label,
            extra ?? '',
          ),
          open
            ? h('div', { className: 'dsh-mc-rows', role: 'list' }, shown.map((row) => renderThreadRow(t, row, byId, now, openSession)))
            : null,
          open && rest > 0
            ? h('button', {
              type: 'button',
              className: 'dsh-mc-more',
              onClick: () => setLimits((state) => ({ ...state, [key]: (state[key] ?? 0) + 20 })),
            }, t('board.showMore', { n: rest }))
            : null,
        )
      }

      return h('section', { className: 'dsh-mc-board', 'aria-label': t('board.title') },
        h('style', { key: 'dsh-mc-style' }, STYLES),
        h('div', { className: 'dsh-mc-head' },
          h('span', { className: 'dsh-mc-title' }, t('board.title')),
          h('span', { className: 'dsh-mc-count' },
            h('span', { className: 'dsh-mc-dot run', 'aria-hidden': true }),
            t('board.running', { n: runningRows.length }),
          ),
          h('span', { className: 'dsh-mc-count' },
            h('span', { className: `dsh-mc-dot ${failedCount > 0 && doneRows.length === failedCount ? 'bad' : 'ok'}`, 'aria-hidden': true }),
            t('board.finished', { n: doneRows.length }),
          ),
          h('span', { className: 'dsh-mc-count' },
            h('span', { className: 'dsh-mc-dot', 'aria-hidden': true }),
            t('board.idle', { n: idleRows.length }),
          ),
          h('span', { className: 'dsh-mc-spacer' }),
          feed.refreshFailed ? h('span', { className: 'dsh-mc-stale' }, t('board.stale')) : null,
          typeof openSidebar === 'function'
            ? h('button', {
              type: 'button',
              className: 'dsh-mc-toggle',
              onClick: () => {
                try { openSidebar() } catch { /* sidebar unavailable */ }
                setExpanded(false)
              },
            }, t('board.sidebar.open'))
            : null,
          h('button', {
            type: 'button',
            className: 'dsh-mc-toggle',
            'aria-expanded': expanded ? 'true' : 'false',
            onClick: () => setExpanded((value) => !value),
          }, expanded ? t('board.collapse') : t('board.expand')),
        ),
        expanded
          ? h('div', { className: 'dsh-mc-body' },
            rows.length === 0
              ? h('div', { className: 'dsh-mc-empty' }, t('board.empty'))
              : null,
            section('running', 'run', t('board.section.running'), runningRows),
            section('finished', failedCount > 0 ? 'bad' : 'ok', t('board.section.finished'), doneRows,
              failedCount > 0 ? ` · ${failedCount} ${taskFailedLabel(t)}` : ''),
            section('idle', '', t('board.section.idle'), idleRows),
          )
          : null,
      )
    }

    /**
     * The optional right-sidebar board: one filterable, paged list. It does not
     * depend on the current session being the coordinator and never touches the
     * existing right-sidebar tabs (it registers a new tab type instead).
     */
    function SidebarBoard(props) {
      const { t: translateFn, openSession } = props

      const t = useCallback((key, params) => translate(translateFn, key, params), [translateFn])
      const feed = useBoardFeed(props, { mode: 'sidebar' })
      const [tab, setTab] = useState('')
      const [limit, setLimit] = useState(20)

      const data = feed.data
      const tasks = data !== null && Array.isArray(data.tasks) ? data.tasks : []
      const rows = data !== null && Array.isArray(data.threads) ? data.threads : deriveThreadsFromTasks(tasks)
      const byNewest = (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      const runningRows = rows.filter((row) => row.state === 'running').sort(byNewest)
      const doneRows = rows.filter((row) => row.state === 'done').sort(byNewest)
      const idleRows = rows.filter((row) => row.state === 'idle').sort(byNewest)
      const failedCount = doneRows.filter((row) => row.failed === true).length
      const activeTab = tab !== '' ? tab : (runningRows.length > 0 ? 'running' : 'finished')
      const lists = { running: runningRows, finished: doneRows, idle: idleRows }
      const list = lists[activeTab] ?? []
      const shown = list.slice(0, limit)
      const rest = list.length - shown.length
      const now = Date.now()

      if (!feed.active || data === null) {
        return h('div', { className: 'dsh-mc-side' },
          h('style', { key: 'dsh-mc-style' }, STYLES),
          h('div', { className: 'dsh-mc-sidehead' },
            h('span', { className: 'dsh-mc-title' }, t('board.title')),
          ),
          h('div', { className: 'dsh-mc-empty' }, t('board.loading')),
        )
      }

      const chips = [
        ['running', 'run', t('board.section.running'), runningRows.length],
        ['finished', failedCount > 0 ? 'bad' : 'ok', t('board.section.finished'), doneRows.length],
        ['idle', '', t('board.section.idle'), idleRows.length],
      ]

      return h('div', { className: 'dsh-mc-side' },
        h('style', { key: 'dsh-mc-style' }, STYLES),
        h('div', { className: 'dsh-mc-sidehead' },
          h('span', { className: 'dsh-mc-title' }, t('board.title')),
          h('span', { className: 'dsh-mc-spacer' }),
          feed.refreshFailed ? h('span', { className: 'dsh-mc-stale' }, t('board.stale')) : null,
        ),
        h('div', { className: 'dsh-mc-chips' },
          chips.map(([key, dotClass, label, n]) => h('button', {
            key,
            type: 'button',
            className: `dsh-mc-chip${activeTab === key ? ' active' : ''}`,
            'aria-pressed': activeTab === key ? 'true' : 'false',
            onClick: () => { setTab(key); setLimit(20) },
          },
            h('span', { className: `dsh-mc-dot ${dotClass}`, 'aria-hidden': true }),
            ` ${label} ${n}`,
          )),
        ),
        list.length === 0
          ? h('div', { className: 'dsh-mc-empty' }, t(activeTab === 'running'
            ? 'board.empty.running'
            : activeTab === 'finished' ? 'board.empty.finished' : 'board.empty.idle'))
          : h('div', { className: 'dsh-mc-rows', role: 'list' }, shown.map((row) => renderThreadRow(t, row, feed.snapshot.byId, now, openSession))),
        rest > 0
          ? h('button', { type: 'button', className: 'dsh-mc-more', onClick: () => setLimit((value) => value + 20) }, t('board.showMore', { n: rest }))
          : null,
      )
    }

    /**
     * Fallback for an older host snapshot without `threads`: derive rows from
     * the dispatch ledger alone (what the board showed before 0.3).
     * @param {Array<any>} tasks
     */
    function deriveThreadsFromTasks(tasks) {
      const latest = new Map()
      for (const task of Array.isArray(tasks) ? tasks : []) {
        if (task === null || typeof task !== 'object' || typeof task.sessionId !== 'string' || task.sessionId === '') continue
        const prev = latest.get(task.sessionId)
        if (prev === undefined || (task.dispatchedAt ?? 0) >= (prev.dispatchedAt ?? 0)) latest.set(task.sessionId, task)
      }
      const rows = []
      for (const task of latest.values()) {
        const state = task.status === 'running' ? 'running' : 'done'
        rows.push({
          sessionId: task.sessionId,
          title: typeof task.title === 'string' ? task.title : '',
          workspaceTitle: typeof task.workspaceTitle === 'string' ? task.workspaceTitle : '',
          state,
          failed: task.status === 'failed',
          updatedAt: state === 'running' ? (task.dispatchedAt ?? 0) : (task.finishedAt ?? task.dispatchedAt ?? 0),
          task: typeof task.task === 'string' ? task.task : '',
          summary: typeof task.summary === 'string' ? task.summary : '',
          dispatchedAt: task.dispatchedAt ?? 0,
          finishedAt: task.finishedAt ?? 0,
        })
      }
      return rows
    }

    /** @param {(key: string, params?: Record<string, unknown>) => string} t */
    function taskFailedLabel(t) {
      // Not a separate dictionary key on purpose: the failure suffix is only an
      // inline qualifier after the finished count; both languages keep it short.
      const zh = t('board.finished', { n: 0 }).startsWith('已完成')
      return zh ? '未完成' : 'failed'
    }

    function BoardTabTitle({ t }) {
      const label = typeof t === 'function' ? t('board.title') : translate(undefined, 'board.title')
      return h('span', null, label)
    }

    return {
      inject: ['slots', 'sessions', 'locale', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(LOCALE_NS, DICTIONARY), 'dsh-main-coordinator 看板文案')
        const tLive = typeof ctx.locale.bind === 'function'
          ? ctx.locale.bind(LOCALE_NS)
          : (key, params) => translate(undefined, key, params)

        // Optional right-sidebar board: a new tab type in the existing
        // sidebar-right tab strip (per-session layouts keep their own tabs).
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: BOARD_TAB_ID,
          kind: BOARD_TAB_KIND,
          keepMounted: true,
          title: () => tLive('board.title'),
          guide: [{
            id: 'board',
            order: 30,
            title: () => tLive('board.title'),
            description: () => tLive('board.sidebar.desc'),
          }],
        }), 'dsh-main-coordinator 侧栏看板 tab')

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

        const callRemote = async (method) => {
          const namespace = ctx.get(REMOTE_NAMESPACE_KEY)
          if (namespace === undefined || namespace === null || typeof namespace[method] !== 'function') {
            throw new Error('namespace-missing')
          }
          const result = await namespace[method]()
          if (result === null || typeof result !== 'object' || result.ok !== true) {
            throw new Error(typeof result?.error?.message === 'string' ? result.error.message : 'call-failed')
          }
          return result.value
        }
        const callBoard = () => callRemote('board')
        const callMeta = () => callRemote('meta')

        const injected = () => ({
          getRemoteState: () => ({ ready, failure }),
          subscribeRemoteState: (listener) => {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
          },
          callBoard,
          callMeta,
          getSessions: () => ctx.sessions,
          openSession: (targetSessionId) => {
            const uiWorkspace = ctx.get('uiWorkspace')
            if (uiWorkspace !== undefined && uiWorkspace !== null) uiWorkspace.openSession(targetSessionId)
          },
          openSidebar: () => {
            const sidebarRight = ctx.get('sidebarRight')
            if (sidebarRight !== undefined && sidebarRight !== null && typeof sidebarRight.openTab === 'function') {
              sidebarRight.openTab(BOARD_TAB_KIND)
            }
          },
        })

        ctx.effect(() => ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'dsh-main-coordinator-board',
          order: 95,
          locale: LOCALE_NS,
          inject: injected,
        }, ThreadBoard)), 'dsh-main-coordinator 线程看板')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: BOARD_TAB_ID,
          locale: LOCALE_NS,
        }, BoardTabTitle)), 'dsh-main-coordinator 侧栏看板标题')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: BOARD_TAB_ID,
          locale: LOCALE_NS,
          inject: injected,
        }, SidebarBoard)), 'dsh-main-coordinator 侧栏看板')
      },
    }
  },
})
