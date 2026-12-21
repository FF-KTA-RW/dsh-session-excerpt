/**
 * 会话截断 — Client 半侧。
 *
 * 入口与界面：
 * 1. `conversation.chat.assistant-actions`：每条已完成回答下方的「截断」等按钮，
 *    二次确认后调用宿主命令，与指令共用同一份宿主实现。
 * 2. `conversation.session.header.utilities`：截断上限开关与跳转。
 * 3. `conversation.chat.commandview`（key `excerpt`）：成功截断的命令结果渲染为
 *    独立「上下文已截断」提示条；其它 excerpt 命令（设上限/报错/运行中）渲染为
 *    中性命令行。不接管宿主的 `compaction` 节点，普通压缩不受影响。
 * 4. `conversation.composer.dock`：常驻的「上下文已截断」摘要。DSH 会把回合结束后的
 *    命令节点收进默认折叠的过程组，commandview 里的完整提示条在折叠时不可见；
 *    输入框下方的摘要取最新一次成功截断，保证刷新/重开后也一直可见。
 * 5. `conversation.chat.turnTail`：已完成回合 footer 里的边界标记。按宿主权威事件
 *    显示两类标记：最新截断的终点（solid「截断边界到此」）与上限锚点（dashed
 *    「截断上限 · 保留到此回答」）。只覆盖收尾回答所在 seq（方案 A）。
 * 6. `conversation.chat.turnTail` 里的旧回合尾徽标兼容层；DSH 0.3.0-rc.4 不渲染
 *    命令源 compaction 节点，该徽标自然不出现。
 *
 * 数据只读：按钮拿不到写入能力，一切改动都由宿主命令完成。
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-excerpt',
  factory: (require) => {
    const NS = 'session-excerpt'

    // 与 marker.js 的 TRUNCATE_SUMMARY_PREFIX 必须逐字一致，
    // 由 test/marker.test.mjs 断言两端没有漂移。
    const TRUNCATE_SUMMARY_PREFIX = '[session-excerpt] '

    // 同步自 marker.js 的 LEGACY_TRUNCATE_SUMMARY_PREFIXES：改名前的会话里
    // 写的是旧前缀，保留它供旧宿主徽标兼容与查回识别。
    const LEGACY_TRUNCATE_SUMMARY_PREFIXES = ['[session-rewind] ']
    const FLOOR_RECORD_TYPE = 'plugin:session-excerpt/floor'

    const React = require('react')
    const E = React.createElement

    /** 可选：有 react-dom 时用真正的居中弹窗，否则退化为内联确认条。 */
    let createPortal
    try {
      const reactDom = require('react-dom')
      createPortal = typeof reactDom?.createPortal === 'function' ? reactDom.createPortal : undefined
    } catch {
      createPortal = undefined
    }

    /** 缺席 useChat 时的安全替代，保持 hook 调用次数稳定。 */
    function useNoopSelector() {
      return undefined
    }

    /** useSyncExternalStore 的安全空订阅/空快照（槽位暂未注入 eventSource 时）。 */
    function noopSubscribe() {
      return () => {}
    }

    function noopBoundary() {
      return undefined
    }

    const STYLE = `
.dsh-truncate-action{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:24px;padding:0 8px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.32));border-radius:6px;background:transparent;color:var(--dsw-alias-text-secondary,inherit);font-size:12px;line-height:1;cursor:pointer;white-space:nowrap}
.dsh-truncate-action:hover:not(:disabled){background:var(--dsw-alias-bg-secondary,rgba(128,128,128,.12));color:var(--dsw-alias-text-primary,inherit)}
.dsh-truncate-action:disabled{opacity:.45;cursor:not-allowed}
.dsh-truncate-error{color:var(--dsw-alias-danger,#d33);font-size:12px;margin-left:6px}
.dsh-truncate-overlay{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.42)}
.dsh-truncate-dialog{width:min(420px,calc(100vw - 32px));box-sizing:border-box;padding:18px 20px 14px;border-radius:12px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.28));background:var(--dsw-alias-bg-primary,#fff);color:var(--dsw-alias-text-primary,inherit);box-shadow:0 12px 40px rgba(0,0,0,.28);font-size:14px;line-height:1.6}
.dsh-truncate-dialog-title{font-weight:600;margin-bottom:8px}
.dsh-truncate-dialog-body{margin:0 0 6px}
.dsh-truncate-dialog-hint{margin:0;font-size:12px;opacity:.68}
.dsh-truncate-dialog-error{margin:8px 0 0;font-size:12px;color:var(--dsw-alias-danger,#d33)}
.dsh-truncate-dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
.dsh-truncate-btn{height:30px;padding:0 14px;border-radius:7px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.32));background:transparent;color:inherit;font-size:13px;cursor:pointer}
.dsh-truncate-btn:disabled{opacity:.5;cursor:not-allowed}
.dsh-truncate-btn-primary{border-color:transparent;background:var(--dsw-alias-brand-primary,#2b6cff);color:#fff;font-weight:600}
.dsh-truncate-inline{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:6px 0;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.28));font-size:12px}
.dsh-truncate-badge{display:inline-flex;align-items:center;gap:6px;margin:4px 0 2px;font-size:12px;opacity:.72}
.dsh-floor-wrap{position:relative;display:inline-flex;align-items:center;gap:4px}
.dsh-floor-menu{position:absolute;top:calc(100% + 4px);left:0;z-index:2147483000;display:flex;flex-direction:column;min-width:168px;padding:4px;border-radius:8px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.32));background:var(--dsw-alias-bg-primary,#fff);box-shadow:0 8px 24px rgba(0,0,0,.18)}
.dsh-floor-item{height:28px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:inherit;font-size:12px;text-align:left;cursor:pointer;white-space:nowrap}
.dsh-floor-item:hover{background:var(--dsw-alias-bg-secondary,rgba(128,128,128,.12))}
.dsh-floor-error{color:var(--dsw-alias-danger,#d33);font-size:12px}
.dsh-excerpt-toast{position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:80;max-width:min(84vw,760px);padding:10px 16px;border-radius:10px;background:rgba(24,24,28,.94);color:#f4f4f5;font-size:13px;line-height:1.5;box-shadow:0 8px 24px rgba(0,0,0,.28);pointer-events:none;white-space:pre-wrap}
.dsh-truncate-action:active:not(:disabled),.dsh-floor-toggle:active:not(:disabled),.dsh-floor-jump:active:not(:disabled){filter:brightness(.88);transform:translateY(1px)}
.dsh-truncate-action:disabled,.dsh-floor-toggle:disabled,.dsh-floor-jump:disabled{opacity:.55;cursor:default}
.dsh-floor-toggle{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 8px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.32));border-radius:6px;background:transparent;color:var(--dsw-alias-text-secondary,inherit);font-size:12px;line-height:1;cursor:pointer;white-space:nowrap}
.dsh-floor-toggle[data-on="true"]{border-color:var(--dsw-alias-brand-primary,#2b6cff);color:var(--dsw-alias-brand-primary,#2b6cff)}
.dsh-floor-jump{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;border:1px dashed var(--dsw-alias-border-secondary,rgba(128,128,128,.32));border-radius:6px;background:transparent;color:var(--dsw-alias-text-secondary,inherit);font-size:12px;line-height:1;cursor:pointer;white-space:nowrap}
.dsh-floor-jump:hover:not(:disabled){border-style:solid}
.dsh-floor-jump:disabled{opacity:.45;cursor:default}
.dsh-excerpt-marker{display:flex;align-items:center;gap:10px;width:100%;box-sizing:border-box;margin:10px 0;padding:0 2px}
.dsh-excerpt-marker-line{flex:1 1 12px;min-width:8px;height:1px;background:var(--dsw-alias-border-secondary,rgba(128,128,128,.28))}
.dsh-excerpt-marker-card{display:flex;flex-direction:column;gap:2px;min-width:0;max-width:min(100%,760px);padding:7px 12px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.28));border-left:3px solid var(--dsw-alias-brand-primary,#2b6cff);border-radius:8px;background:var(--dsw-alias-bg-secondary,rgba(128,128,128,.08));color:var(--dsw-alias-text-secondary,inherit);font-size:12px;line-height:1.5}
.dsh-excerpt-marker-title{display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;line-height:1.4;color:var(--dsw-alias-text-primary,inherit);white-space:nowrap}
.dsh-excerpt-marker-icon{font-size:12px;line-height:1}
.dsh-excerpt-marker-detail{min-width:0;overflow-wrap:anywhere}
.dsh-excerpt-command{display:flex;align-items:baseline;gap:6px;padding:4px 0;font-size:12px;line-height:1.55;color:var(--dsw-alias-text-secondary,inherit)}
.dsh-excerpt-command-icon{flex:none;opacity:.55}
.dsh-excerpt-command-title{flex:none;font-weight:600;color:var(--dsw-alias-text-primary,inherit)}
.dsh-excerpt-command-text{min-width:0;overflow-wrap:anywhere}
.dsh-excerpt-command[data-state="error"] .dsh-excerpt-command-icon,.dsh-excerpt-command[data-state="error"] .dsh-excerpt-command-text{color:var(--dsw-alias-danger,#d33);opacity:1}
.dsh-excerpt-command[data-state="running"] .dsh-excerpt-command-text{opacity:.7}
.dsh-excerpt-dock{display:flex;align-items:center;gap:6px;min-width:0;max-width:min(62vw,620px);box-sizing:border-box;padding:3px 8px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.28));border-left:3px solid var(--dsw-alias-brand-primary,#2b6cff);border-radius:6px;background:var(--dsw-alias-bg-secondary,rgba(128,128,128,.08));color:var(--dsw-alias-text-secondary,inherit);font-size:12px;line-height:1.5}
.dsh-excerpt-dock-icon{flex:none;font-size:12px;line-height:1}
.dsh-excerpt-dock-title{flex:none;font-weight:600;color:var(--dsw-alias-text-primary,inherit);white-space:nowrap}
.dsh-excerpt-dock-detail{min-width:0;max-width:40ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-excerpt-boundary{display:flex;align-items:center;gap:10px;width:100%;box-sizing:border-box;margin:2px 0;padding:0 2px}
.dsh-excerpt-boundary-line{flex:1 1 12px;min-width:8px;height:1px;background:var(--dsw-alias-border-secondary,rgba(128,128,128,.28))}
.dsh-excerpt-boundary-card{display:flex;flex-direction:column;gap:2px;min-width:0;max-width:min(100%,760px);padding:7px 12px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.28));border-left:3px solid var(--dsw-alias-brand-primary,#2b6cff);border-radius:8px;background:var(--dsw-alias-bg-secondary,rgba(128,128,128,.08));color:var(--dsw-alias-text-secondary,inherit);font-size:12px;line-height:1.5}
.dsh-excerpt-boundary-title{display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;line-height:1.4;color:var(--dsw-alias-text-primary,inherit);white-space:nowrap}
.dsh-excerpt-boundary-detail{min-width:0;overflow-wrap:anywhere}
.dsh-excerpt-boundary[data-boundary-kind="limit"] .dsh-excerpt-boundary-line{height:0;border-top:1px dashed var(--dsw-alias-warning,#d98e04);background:transparent}
.dsh-excerpt-boundary[data-boundary-kind="limit"] .dsh-excerpt-boundary-card{border-style:dashed;border-left-style:solid;border-left-width:3px;border-left-color:var(--dsw-alias-warning,#d98e04)}
`

    /**
     * 是否是本插件写出的截断摘要文本（当前或历史前缀）。
     * @param {unknown} text 候选摘要
     * @returns {boolean} 命中时为 true
     */
    function isTruncateSummary(text) {
      return typeof text === 'string'
        && (text.startsWith(TRUNCATE_SUMMARY_PREFIX)
          || LEGACY_TRUNCATE_SUMMARY_PREFIXES.some(prefix => text.startsWith(prefix)))
    }

    /**
     * 判断一个 Chat 节点是否是本插件写入的截断标记（旧宿主压缩折叠行徽标兼容）。
     * DSH 0.3.0-rc.4 起命令源 compaction 不生成 Chat 节点；当前可见标记由 ExcerptCommandRow 渲染。
     * @param {unknown} node Chat 节点
     * @returns {boolean} 命中时为 true
     */
    function isTruncateNode(node) {
      if (node === null || typeof node !== 'object') return false
      if (node.kind !== 'compaction') return false
      const summary = node.data?.summary
      return isTruncateSummary(summary)
    }

    /**
     * 是否是一次成功截断的命令结果。
     * runExcerpt 只在截断成功时返回 sourceEventSeq（summarySeq）；设上限/清除/报错没有它。
     * @param {unknown} outcome CommandNode.outcome
     * @returns {boolean} 命中时为 true
     */
    function isTruncateCommandOutcome(outcome) {
      return outcome !== null && typeof outcome === 'object'
        && outcome.kind === 'success'
        && Number.isSafeInteger(outcome.sourceEventSeq) && outcome.sourceEventSeq >= 0
    }

    /**
     * `/excerpt` 命令行的专属渲染（conversation.chat.commandview 的 excerpt key）。
     * 成功截断 → 独立提示条；其它 excerpt 命令 → 中性命令行（保留运行/失败状态）。
     * 纯函数组件：不使用 hooks/state/effects，只依赖宿主传入的本次 node。
     * @param {object} props 槽位 props（owner: node = CommandNode）
     */
    function ExcerptCommandRow(props) {
      const node = props?.node
      const outcome = node?.outcome
      const title = typeof node?.name === 'string' && node.name !== '' ? node.name : 'excerpt'
      if (isTruncateCommandOutcome(outcome)) {
        const detail = typeof outcome.text === 'string' && outcome.text.trim() !== ''
          ? outcome.text
          : '更早的对话已从上下文截断。'
        return E('div', { className: 'dsh-excerpt-marker', 'data-dsh-truncate': 'marker' },
          E('span', { className: 'dsh-excerpt-marker-line', 'aria-hidden': true }),
          E('div', { className: 'dsh-excerpt-marker-card' },
            E('span', { className: 'dsh-excerpt-marker-title' },
              E('span', { className: 'dsh-excerpt-marker-icon', 'aria-hidden': true }, '✂'),
              '上下文已截断'),
            E('span', { className: 'dsh-excerpt-marker-detail' }, detail)),
          E('span', { className: 'dsh-excerpt-marker-line', 'aria-hidden': true }))
      }
      const running = outcome === null || outcome === undefined
      const failed = !running && outcome.kind === 'error'
      const state = running ? 'running' : failed ? 'error' : 'ok'
      const summary = running
        ? '正在执行…'
        : (typeof outcome.text === 'string' && outcome.text !== ''
          ? outcome.text
          : (failed ? '命令失败。' : '命令完成。'))
      return E('div', {
        className: 'dsh-excerpt-command',
        'data-dsh-truncate': 'command',
        'data-state': state,
      },
      E('span', { className: 'dsh-excerpt-command-icon', 'aria-hidden': true }, '›'),
      E('span', { className: 'dsh-excerpt-command-title' }, title),
      E('span', { className: 'dsh-excerpt-command-text' }, summary))
    }

    /**
     * 在已经加载的 Chat 节点里找最新一次成功截断，返回它的 CommandNode.data。
     * 返回对象直接来自快照，保证 useChat selector 在快照不变时引用稳定。
     * @param {unknown} snapshot ChatSnapshot
     * @returns {object | undefined} 最新成功截断的命令数据
     */
    function latestTruncateCommand(snapshot) {
      const nodes = snapshot?.nodes
      if (nodes === null || nodes === undefined || typeof nodes.values !== 'function') return undefined
      let latest
      for (const node of nodes.values()) {
        if (node?.kind !== 'command' || node.data?.name !== 'excerpt') continue
        if (!isTruncateCommandOutcome(node.data.outcome)) continue
        if (latest === undefined || node.data.seq > latest.seq) latest = node.data
      }
      return latest
    }

    /**
     * 输入框下方的常驻截断摘要。
     *
     * 不能只在 `conversation.chat.commandview` 里画分隔条：回合结束后的命令节点会被
     * DSH 收进默认折叠的过程组，用户不展开就看不到里面的提示条。这里读取同一份
     * ChatSnapshot 的最新成功截断，固定显示在 composer dock；完整提示条仍留在命令组里。
     * @param {object} props 槽位 props（composer.dock 的 session 作用域会提供 useChat）
     */
    function ExcerptDockNotice(props) {
      const useSnap = typeof props?.useChat === 'function' ? props.useChat : useNoopSelector
      const latest = useSnap(snapshot => latestTruncateCommand(snapshot))
      if (latest === undefined) return null
      const outcome = latest.outcome
      const detail = typeof outcome?.text === 'string' && outcome.text.trim() !== ''
        ? outcome.text
        : '更早的对话已从上下文截断。'
      return E('div', {
        className: 'dsh-excerpt-dock',
        'data-dsh-truncate': 'dock',
        role: 'status',
        title: detail,
      },
      E('span', { className: 'dsh-excerpt-dock-icon', 'aria-hidden': true }, '✂'),
      E('span', { className: 'dsh-excerpt-dock-title' }, '上下文已截断'),
      E('span', { className: 'dsh-excerpt-dock-detail' }, detail))
    }

    /** 取消息内容里的文本块；只用于本插件写出的摘要文本识别与展示。 */
    function blocksText(content) {
      if (!Array.isArray(content)) return ''
      let text = ''
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') text += block.text
      }
      return text
    }

    /** 去掉日志摘要前缀，边界卡片刻意不展示内部前缀。 */
    function stripTruncateSummaryPrefix(text) {
      if (text.startsWith(TRUNCATE_SUMMARY_PREFIX)) return text.slice(TRUNCATE_SUMMARY_PREFIX.length)
      for (const prefix of LEGACY_TRUNCATE_SUMMARY_PREFIXES) {
        if (text.startsWith(prefix)) return text.slice(prefix.length)
      }
      return text
    }

    /**
     * 把单条 durable 事件归并到边界状态。
     *
     * 只认同两类权威来源：
     * - `plugin:session-excerpt/floor`：宿主日志里的最新 floor 快照（无 at 表示清除）；
     * - 本插件写的 `user/message` replace 检查点：必须带 compact-checkpoint 来源、
     *   surfaceOp replace 的 startSeq/endSeq、以及本插件摘要前缀，不能误认宿主 /compact。
     * @param {{floor?: object, truncation?: object}} state 当前状态
     * @param {any} event 原始会话事件
     * @returns {{floor?: object, truncation?: object}} 新状态（无相关事件时原样返回）
     */
    function reduceExcerptBoundary(state, event) {
      if (event === null || typeof event !== 'object') return state
      if (event.type === FLOOR_RECORD_TYPE) {
        const data = event.data
        if (data === null || typeof data !== 'object') return state
        const floor = {
          at: Number.isSafeInteger(data.at) && data.at >= 0 ? data.at : undefined,
          keepPrompt: data.keepPrompt !== false,
          turn: Number.isSafeInteger(data.turn) ? data.turn : undefined,
        }
        return { floor, truncation: state?.truncation }
      }
      if (event.type !== 'user/message') return state
      const op = event.surfaceOp
      if (op?.op !== 'replace') return state
      if (!Number.isSafeInteger(op.startSeq) || !Number.isSafeInteger(op.endSeq)
        || op.startSeq < 0 || op.endSeq < op.startSeq) return state
      const source = event.data?.source
      if (source?.kind !== 'compact-checkpoint') return state
      const text = blocksText(event.data?.content)
      if (!isTruncateSummary(text)) return state
      const truncation = {
        startSeq: op.startSeq,
        endSeq: op.endSeq,
        seq: Number.isSafeInteger(event.seq) ? event.seq : undefined,
        text: stripTruncateSummaryPrefix(text),
        compactionId: source.compactionId,
      }
      return { floor: state?.floor, truncation }
    }

    /**
     * 从当前连续事件窗口全量推导边界状态（初始打开、重载或加载更早页时使用）。
     * @param {{entries?: readonly any[]}} window 会话事件窗口
     * @returns {{floor?: object, truncation?: object}} 边界状态
     */
    function deriveExcerptBoundary(window) {
      let state = EMPTY_BOUNDARY_STATE
      const entries = window?.entries
      if (!Array.isArray(entries)) return state
      for (const entry of entries) {
        if (entry?.type !== 'event') continue
        state = reduceExcerptBoundary(state, entry.event)
      }
      return state
    }

    /**
     * 读取并缓存一个会话事件源的边界状态。
     *
     * 流式 token 会高频追加 transient `assistant/live-chunk`；不能在每次发布时重扫
     * 整个窗口。append 只归并新增 entry，replace/prepend 才全量重建；无关事件保持
     * 原状态对象引用，让 useSyncExternalStore 的 Object.is 比较能跳过渲染。
     * @param {{getSnapshot: () => any}} source SessionBinding.eventSource
     * @returns {{floor?: object, truncation?: object}} 稳定状态对象
     */
    function readExcerptBoundary(source) {
      const window = source?.getSnapshot?.()
      if (window === undefined || window === null) return undefined
      const cached = boundaryStateCache.get(source)
      if (cached !== undefined && cached.window === window) return cached.state
      let state
      if (cached !== undefined && window.revision === cached.window?.revision + 1
        && window.change?.kind === 'append') {
        state = cached.state
        for (const entry of window.change.entries ?? []) {
          if (entry?.type !== 'event') continue
          state = reduceExcerptBoundary(state, entry.event)
        }
      } else {
        state = deriveExcerptBoundary(window)
      }
      boundaryStateCache.set(source, { window, state })
      return state
    }

    const boundaryStateCache = new WeakMap()
    const EMPTY_BOUNDARY_STATE = Object.freeze({ floor: undefined, truncation: undefined })

    /** 边界标记的左右线 + 中央卡片；限制与真实截断共用结构、用 kind 区分样式。 */
    function ExcerptBoundaryRow(props) {
      const kind = props.kind
      return E('div', {
        className: 'dsh-excerpt-boundary',
        'data-dsh-truncate': 'boundary',
        'data-boundary-kind': kind,
        title: props.detail,
      },
      E('span', { className: 'dsh-excerpt-boundary-line', 'aria-hidden': true }),
      E('div', { className: 'dsh-excerpt-boundary-card' },
        E('span', { className: 'dsh-excerpt-boundary-title' }, props.title),
        E('span', { className: 'dsh-excerpt-boundary-detail' }, props.detail)),
      E('span', { className: 'dsh-excerpt-boundary-line', 'aria-hidden': true }))
    }

    /**
     * 已完成回合 footer 的边界标记（方案 A）。
     *
     * TurnTailOwnerProps.seq 对该回合的收尾回答给出稳定 seq：
     * - 最新截断检查点 endSeq 与它相等 → 实线「截断边界到此」；
     * - 宿主最新 floor.at 与它相等 → 虚线「截断上限 · 保留到此回答」。
     * 数据来自 SessionBinding.eventSource（宿主日志），不读取 localStorage 镜像，
     * 因此按钮、手敲命令、清除、切换上限以及新增截断都能在事件到达时自动更新。
     * @param {object} props 槽位 props（含 seq 与 inject 提供的订阅/读取函数）
     */
    function ExcerptBoundary(props) {
      const subscribe = typeof props?.subscribeBoundary === 'function' ? props.subscribeBoundary : noopSubscribe
      const read = typeof props?.readBoundary === 'function' ? props.readBoundary : noopBoundary
      const state = React.useSyncExternalStore(subscribe, read, read)
      if (state === undefined || state === null) return null
      const seq = props?.seq
      const truncatedHere = state.truncation !== undefined && typeof seq === 'number'
        && state.truncation.endSeq === seq
      const limitHere = state.floor !== undefined && typeof seq === 'number'
        && state.floor.at === seq
      if (!truncatedHere && !limitHere) return null
      return E(React.Fragment, null,
        truncatedHere
          ? E(ExcerptBoundaryRow, {
            key: 'truncated',
            kind: 'truncated',
            title: '✂ 截断边界到此',
            detail: state.truncation.text.trim() !== ''
              ? state.truncation.text
              : '更早的内容已从上下文截断，完整历史仍保留在本地。',
          })
          : null,
        limitHere
          ? E(ExcerptBoundaryRow, {
            key: 'limit',
            kind: 'limit',
            title: '⌅ 截断上限 · 保留到此回答',
            detail: '之后的内容才会在截断时移出当前上下文。',
          })
          : null)
    }

    /**
     * 确认弹窗（可选 portal）。
     * @param {object} props
     */
    function ConfirmDialog({
      onConfirm, onCancel, busy, error,
      title = '会话截断',
      body = '点击“确定”将截断本条及之前的对话内容。',
      hint = '历史记录仍会保留在本地，只是不再进入模型上下文，需要时可让 AI 查回。',
      busyLabel = '截断中…',
    }) {
      React.useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape') onCancel()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onCancel])

      const stop = event => event.stopPropagation()
      const dialog = E('div', {
        className: 'dsh-truncate-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title,
        onClick: stop,
      },
      E('div', { className: 'dsh-truncate-dialog-title' }, title),
      E('p', { className: 'dsh-truncate-dialog-body' }, body),
      E('p', { className: 'dsh-truncate-dialog-hint' }, hint),
      error === undefined || error === null
        ? null
        : E('p', { className: 'dsh-truncate-dialog-error', role: 'alert' }, String(error)),
      E('div', { className: 'dsh-truncate-dialog-actions' },
        E('button', { type: 'button', className: 'dsh-truncate-btn', onClick: onCancel, disabled: busy }, '取消'),
        E('button', {
          type: 'button',
          className: 'dsh-truncate-btn dsh-truncate-btn-primary',
          onClick: onConfirm,
          disabled: busy,
        }, busy ? busyLabel : '确定')))

      const overlay = E('div', { className: 'dsh-truncate-overlay', onClick: onCancel }, dialog)
      if (createPortal === undefined || typeof document === 'undefined') return overlay
      return createPortal(overlay, document.body)
    }

    /**
     * 「截断」按钮：把当前回答映射回 surface 节点 seq，再交给宿主命令。
     * @param {object} props 槽位 props
     */
    function TruncateAction(props) {
      const { messageId, useChat, runExcerpt, sessionId } = props
      const useSnap = typeof useChat === 'function' ? useChat : useNoopSelector

      // finalNode.seq 是 durable 的 assistant/message 事件 seq，本身就是 surface 节点；
      // anchorSeq 只是 Chat 流程锚点，不保证等于 surface 节点。
      const seq = useSnap((snapshot) => {
        if (snapshot === null || snapshot === undefined || messageId === undefined) return undefined
        for (const node of snapshot.nodes.values()) {
          if (node?.kind !== 'assistant-step') continue
          const finalNode = node.data?.finalNode
          if (finalNode?.messageId === messageId && typeof finalNode.seq === 'number') return finalNode.seq
        }
        return undefined
      })

      const [confirming, setConfirming] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(undefined)

      const available = typeof seq === 'number' && typeof sessionId === 'string'
        && typeof runExcerpt === 'function'

      const cancel = React.useCallback(() => {
        if (busy) return
        setConfirming(false)
        setError(undefined)
      }, [busy])

      const confirm = React.useCallback(() => {
        if (busy) return
        setBusy(true)
        setError(undefined)
        Promise.resolve()
          .then(() => runExcerpt(sessionId, seq))
          .then((outcome) => {
            setConfirming(false)
            showToast(typeof outcome?.text === 'string' ? outcome.text : '已截断')
          })
          .catch((cause) => { setError(cause instanceof Error ? cause.message : String(cause)) })
          .finally(() => { setBusy(false) })
      }, [busy, runExcerpt, sessionId, seq])

      if (!available) return null

      return E(React.Fragment, null,
        E('button', {
          type: 'button',
          className: 'dsh-truncate-action',
          title: '截断本条及之前的对话内容，节省上下文 token',
          'aria-label': '截断到这条回答',
          'data-dsh-truncate': 'action',
          onClick: () => { setConfirming(true) },
        }, '✂ 截断'),
        confirming
          ? E(ConfirmDialog, { onConfirm: confirm, onCancel: cancel, busy, error })
          : error === undefined
            ? null
            : E('span', { className: 'dsh-truncate-error', role: 'alert' }, String(error)))
    }

    /**
     * 「延续重组」按钮：把当前保留到这条回答为止的上下文复制为新会话并打开。
     *
     * 入口按需求放在每轮已完成回答的操作行；实际动作由宿主 `/carry` 完成。
     * 成功后 runCarry（apply 内注入）会负责把界面切到新会话，并在失败时降级说明。
     * @param {object} props 槽位 props
     */
    function CarryAction(props) {
      const { messageId, useChat, sessionId, runCarry } = props
      const useSnap = typeof useChat === 'function' ? useChat : useNoopSelector
      // 与截断按钮相同：assistant-step 的 finalNode.seq 才是 durable 的 surface 节点 seq。
      const seq = useSnap((snapshot) => {
        if (snapshot === null || snapshot === undefined || messageId === undefined) return undefined
        for (const node of snapshot.nodes.values()) {
          if (node?.kind !== 'assistant-step') continue
          const finalNode = node.data?.finalNode
          if (finalNode?.messageId === messageId && typeof finalNode.seq === 'number') return finalNode.seq
        }
        return undefined
      })
      const [confirming, setConfirming] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(undefined)

      const available = typeof seq === 'number' && typeof sessionId === 'string' && typeof runCarry === 'function'
      const cancel = React.useCallback(() => {
        if (busy) return
        setConfirming(false)
        setError(undefined)
      }, [busy])
      const confirm = React.useCallback(() => {
        if (busy) return
        setBusy(true)
        setError(undefined)
        Promise.resolve()
          .then(() => runCarry(sessionId, seq))
          .then((outcome) => {
            setConfirming(false)
            setError(undefined)
            showToast(typeof outcome?.text === 'string' ? outcome.text : '已延续重组')
          })
          .catch((cause) => { setError(cause instanceof Error ? cause.message : String(cause)) })
          .finally(() => { setBusy(false) })
      }, [busy, runCarry, sessionId, seq])

      if (!available) return null

      return E(React.Fragment, null,
        E('button', {
          type: 'button',
          className: 'dsh-truncate-action',
          title: '保留到这条回答为止，把当前保留的对话复制为一个新会话',
          'aria-label': '延续重组',
          'data-dsh-truncate': 'carry',
          onClick: () => { setConfirming(true) },
        }, '延续重组'),
        confirming
          ? E(ConfirmDialog, {
              onConfirm: confirm,
              onCancel: cancel,
              busy,
              error,
              title: '延续重组',
              body: '点击“确定”将把当前上下文中保留到这条回答为止的对话复制为一个新会话，并自动打开它。这条回答之后的内容不会带过去。',
              hint: '原会话保持不变；新会话不会带上旧的系统提示词、用户提示词或截断标记，它们由新会话自行重新注入。当前回合进行中时请等它结束。',
              busyLabel: '延续重组中…',
            })
          : null)
    }

    // ── 上限状态：客户端镜像 ─────────────────────────────────────
    // 权威数据在会话日志里，客户端拿不到读取接口，因此维护一份镜像：
    // 每次设置后由命令结果更新，并落到 localStorage（刷新后仍在）。
    const FLOOR_STORAGE_PREFIX = 'dsh-session-excerpt:floor:'
    const floorCache = new Map()
    const floorListeners = new Set()

    /** 读 localStorage 里该会话的镜像。 */
    function storedFloor(sessionId) {
      try {
        const raw = globalThis.localStorage?.getItem(FLOOR_STORAGE_PREFIX + sessionId)
        return raw === null || raw === undefined ? undefined : JSON.parse(raw)
      } catch {
        return undefined
      }
    }

    /** 取该会话的上限镜像；没有就按默认（合并开启、无锚点）。 */
    function getFloor(sessionId) {
      if (typeof sessionId !== 'string') return { keepPrompt: true, at: undefined, turn: undefined }
      if (!floorCache.has(sessionId)) {
        const stored = storedFloor(sessionId)
        floorCache.set(sessionId, stored ?? { keepPrompt: true, at: undefined, turn: undefined })
      }
      return floorCache.get(sessionId)
    }

    /** 更新镜像并通知所有订阅者。 */
    function setFloor(sessionId, next) {
      if (typeof sessionId !== 'string') return
      floorCache.set(sessionId, next)
      try {
        globalThis.localStorage?.setItem(FLOOR_STORAGE_PREFIX + sessionId, JSON.stringify(next))
      } catch {
        // 存不下就只留内存，不影响本次会话。
      }
      for (const listener of floorListeners) listener()
    }

    /** 订阅镜像变化。 */
    function useFloor(sessionId) {
      const [, bump] = React.useState(0)
      React.useEffect(() => {
        const listener = () => bump(value => value + 1)
        floorListeners.add(listener)
        return () => { floorListeners.delete(listener) }
      }, [])
      return getFloor(sessionId)
    }

    // 截断会把它所在回合的尾部一起换掉，徽标随之消失；顶栏里的小字又太不显眼。
    // 改成浮层：独立于任何列与滚动容器，位置固定在视口上方。
    const toastListeners = new Set()
    let toastText
    let toastTimer

    /** 弹出一条提示，8 秒后自动消失。 */
    function showToast(text) {
      if (typeof text !== 'string' || text === '') return
      toastText = text
      for (const listener of toastListeners) listener()
      globalThis.clearTimeout(toastTimer)
      toastTimer = globalThis.setTimeout(() => {
        toastText = undefined
        for (const listener of toastListeners) listener()
      }, 8000)
    }

    /** 订阅浮层文本。 */
    function useToast() {
      const [, bump] = React.useState(0)
      React.useEffect(() => {
        const listener = () => bump(value => value + 1)
        toastListeners.add(listener)
        return () => { toastListeners.delete(listener) }
      }, [])
      return toastText
    }

    /** 顶部浮层。 */
    function NoticeToast() {
      const text = useToast()
      if (text === undefined) return null
      return E('div', { className: 'dsh-excerpt-toast', role: 'status' }, text)
    }

    /**
     * 从命令结果里取上限。
     *
     * 宿主把设置结果渲染成「已设置截断上限：at:21 (第 2 轮)。」，这里把它读回镜像，
     * 免得客户端再猜一次轮次。
     * @param {unknown} result 命令结果
     * @param {object} fallback 读不出来时的兜底
     * @returns {object} 上限镜像
     */
    function floorFromResult(result, fallback) {
      const text = String(result?.text ?? result?.result?.text ?? '')
      const turn = /第 (\d+) 轮/u.exec(text)
      const at = /at:(\d+)/u.exec(text)
      const keepPrompt = text.includes('off') ? false : true
      return {
        keepPrompt,
        at: at === null ? fallback.at : Number(at[1]),
        turn: turn === null ? fallback.turn : Number(turn[1]),
      }
    }

    /**
     * 会话页顶部的两个控件：用户提示词开关 + 跳转到截断上限。
     *
     * 放在 header utilities 而不是每轮对话后面——它描述的是整个会话的策略，
     * 不是某一条消息的属性。
     * @param {object} props 槽位 props
     */
    function HeaderControls(props) {
      const { runCommand } = props
      const sessionId = props.sessionId ?? props.session?.id ?? props.id
      const floor = useFloor(sessionId)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(undefined)

      const keep = floor.keepPrompt !== false
      const anchored = typeof floor.at === 'number'

      const toggleKeep = () => {
        if (busy || typeof sessionId !== 'string') return
        setBusy(true)
        setError(undefined)
        Promise.resolve()
          .then(() => runCommand(sessionId, `--keep-prompt ${keep ? 'off' : 'on'}`))
          .then(() => { setFloor(sessionId, { ...getFloor(sessionId), keepPrompt: !keep }) })
          .catch((cause) => { setError(cause instanceof Error ? cause.message : String(cause)) })
          .finally(() => { setBusy(false) })
      }

      const jump = () => {
        if (!anchored) return
        const node = typeof document === 'undefined'
          ? null
          : document.querySelector(`[data-dsh-seq="${floor.at}"]`)
        if (node === null) {
          setError('截断上限在当前视图之外，滚动到该位置后再试。')
          return
        }
        setError(undefined)
        node.scrollIntoView({ block: 'center', behavior: 'smooth' })
      }

      const turnLabel = typeof floor.turn === 'number' ? `第 ${floor.turn} 轮` : `seq ${floor.at}`

      return E(React.Fragment, null,
        E('button', {
          type: 'button',
          className: 'dsh-floor-toggle',
          'data-on': keep ? 'true' : 'false',
          'data-dsh-truncate': 'keep-prompt',
          title: keep ? '开启：截断时合并用户提示词并保留基线' : '关闭：用户提示词会随对话一起被截断',
          disabled: busy,
          'aria-pressed': keep ? 'true' : 'false',
          onClick: toggleKeep,
        }, keep ? '用户提示词：保留' : '用户提示词：不保留'),
        E('button', {
          type: 'button',
          className: 'dsh-floor-jump',
          'data-dsh-truncate': 'jump',
          disabled: !anchored,
          title: anchored ? `截断上限在${turnLabel}，点击跳转` : '还没有设置截断上限',
          onClick: jump,
        }, '⇥ 跳转至截断上限'),
        error === undefined
          ? null
          : E('span', { className: 'dsh-floor-error', role: 'alert' }, String(error)))
    }

    /**
     * 「设为截断上限」按钮：把当前回答设为保留界线，再点一次清除。
     * @param {object} props 槽位 props
     */
    function FloorAction(props) {
      const { messageId, useChat, runFloor, sessionId } = props
      const useSnap = typeof useChat === 'function' ? useChat : useNoopSelector
      const floor = useFloor(sessionId)

      // 与截断按钮相同的映射：finalNode.seq 才是 durable 的 surface 节点 seq。
      const seq = useSnap((snapshot) => {
        if (snapshot === null || snapshot === undefined || messageId === undefined) return undefined
        for (const node of snapshot.nodes.values()) {
          if (node?.kind !== 'assistant-step') continue
          const finalNode = node.data?.finalNode
          if (finalNode?.messageId === messageId && typeof finalNode.seq === 'number') return finalNode.seq
        }
        return undefined
      })

      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(undefined)

      const available = typeof sessionId === 'string' && typeof runFloor === 'function'
      const isAnchor = typeof seq === 'number' && floor.at === seq

      const toggle = React.useCallback(() => {
        if (busy) return
        if (typeof seq !== 'number') return
        setBusy(true)
        setError(undefined)
        const args = isAnchor ? '--anchor none' : `--anchor ${seq}`
        Promise.resolve()
          .then(() => runFloor(sessionId, args))
          .then((result) => {
            const base = getFloor(sessionId)
            setFloor(sessionId, isAnchor
              ? { ...base, at: undefined, turn: undefined }
              : floorFromResult(result, { ...base, at: seq }))
            // 按钮只说明「设没设」，轮次由宿主算，直接弹出来省得用户去悬停。
            showToast(isAnchor ? '已清除截断上限' : (typeof result?.text === 'string' ? result.text : '已设置截断上限'))
          })
          .catch((cause) => { setError(cause instanceof Error ? cause.message : String(cause)) })
          .finally(() => { setBusy(false) })
      }, [busy, isAnchor, runFloor, seq, sessionId])

      if (!available) return null

      return E('span', { className: 'dsh-floor-wrap', 'data-dsh-seq': typeof seq === 'number' ? String(seq) : undefined },
        E('button', {
          type: 'button',
          className: 'dsh-truncate-action',
          title: isAnchor ? '点击清除截断上限' : '把这条回答设为保留界线：之后的内容才会被截断',
          'aria-label': isAnchor ? '已设为截断上限' : '设为截断上限',
          'aria-pressed': isAnchor ? 'true' : 'false',
          'data-dsh-truncate': 'floor',
          disabled: busy,
          onClick: toggle,
        }, isAnchor ? '⌅ 已设为截断上限' : '⌅ 设为截断上限'),
        error === undefined
          ? null
          : E('span', { className: 'dsh-floor-error', role: 'alert' }, String(error)))
    }

    /**
     * 回答操作行里的两个按钮：上限在前、截断在后。
     *
     * 同一次槽位注册输出两个按钮，避免对同一槽位重复 inject。
     * @param {object} props 槽位 props
     */
    function ExcerptActions(props) {
      return E(React.Fragment, null,
        E(FloorAction, props),
        E(TruncateAction, props),
        E(CarryAction, props))
    }

    /**
     * 截断徽标：只在发生过截断的那个回合尾部渲染。
     * @param {object} props 槽位 props
     */
    function TruncateBadge(props) {
      const { turn, useChat } = props
      const useSnap = typeof useChat === 'function' ? useChat : useNoopSelector
      const turnNumber = turn?.turn

      const hasMarker = useSnap((snapshot) => {
        if (snapshot === null || snapshot === undefined) return false
        if (typeof turnNumber !== 'number') return false
        const keys = snapshot.locations.getTurn(turnNumber)
        if (!Array.isArray(keys)) return false
        for (const key of keys) {
          if (isTruncateNode(snapshot.nodes.get(key))) return true
        }
        return false
      })

      if (hasMarker !== true) return null
      return E('div', { className: 'dsh-truncate-badge', 'data-dsh-truncate': 'badge' },
        E('span', { 'aria-hidden': true }, '⌁'),
        E('span', null, '以上对话已从上下文截断'))
    }

    /**
     * @param {object} ctx Client 上下文
     */
    function apply(ctx) {
      const resolve = (key) => {
        try {
          return ctx.get(key)
        } catch {
          return undefined
        }
      }

      const slots = resolve('slots')
      if (slots === undefined || typeof slots.register !== 'function') return

      if (typeof document !== 'undefined') {
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-dsh-truncate', 'style')
          style.textContent = STYLE
          document.head.appendChild(style)
          return () => { style.remove() }
        }, `${NS}: styles`)
      }

      /**
       * 通过宿主命令执行截断：按钮与 `/excerpt` 共用同一份实现。
       *
       * `remote` 是带注入守卫的代理，`remote.commands` 是**独立的注入键**：
       * 只声明 `remote` 而未声明 `remote.commands` 时读取该属性会抛
       * `cannot get property "remote.commands" without inject`。
       * 插件级 inject 已声明两者（与 dsh-client-ui-commands 自身的写法一致）。
       * @param {string} sessionId 会话 id
       * @param {number} seq 截断到该 surface 节点 seq
       * @returns {Promise<unknown>}
       */
      const runExcerpt = (sessionId, seq) => runCommand(sessionId, `--upto ${seq}`)

      /**
       * 设置截断上限：`/excerpt --floor <取值>`。
       *
       * 与截断按钮同样的失败处理——宿主返回 `ok: false` 时抛出，让错误可见，
       * 而不是静默当作成功。
       * @param {string} sessionId 会话 id
       * @param {string} value 上限取值（system / prompt / at:&lt;seq&gt;）
       * @returns {Promise<unknown>}
       */
      /**
       * 设置/清除截断上限：按钮把完整参数拼好后交给这里。
       * @param {string} sessionId 会话 id
       * @param {string} args 命令参数（形如 `--anchor 42` 或 `--anchor none`）
       * @returns {Promise<unknown>}
       */
      /**
       * 执行任意斜杠命令并归一化结果；ok:false 与 kind:error 都抛错。
       * @param {string} sessionId 命令落到的会话 id
       * @param {string} commandLine 完整命令行（如 `/excerpt --upto 42` 或 `/carry`）
       * @returns {Promise<unknown>} 归一化后的命令结果（含 kind/text）
       */
      const executeCommand = async (sessionId, commandLine) => {
        const result = await ctx.remote.commands.execute(sessionId, commandLine, [])
        if (result !== undefined && result !== null && result.ok === false) {
          const code = result.error?.code ?? 'unknown'
          const message = result.error?.message ?? '命令执行失败'
          throw new Error(`${message}（${code}）`)
        }
        // 命令「执行成功」但处理器自己返回了错误（例如持久化被宿主拒绝）时，
        // ok 仍是 true，错误在结果里。宿主的返回值是 { commandId, result: { kind, text } }，
        // 读成 value.kind 会永远取不到——界面翻转、轮次显示成 seq 都是这个原因。
        const settled = result?.value ?? result
        const outcome = settled?.result ?? settled
        if (outcome !== undefined && outcome !== null && outcome.kind === 'error') {
          throw new Error(outcome.text ?? '命令执行失败')
        }
        return outcome ?? settled
      }

      const runCommand = (sessionId, args) => executeCommand(sessionId, `/excerpt ${args}`)

      /** 宿主命令文本里的新会话 id（session-<uuid>）。 */
      const CARRY_SESSION_ID = /session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u

      /**
       * 新会话由宿主直接落盘并挂进工作区，客户端不会主动重拉会话列表；不刷新时
       * `uiWorkspace.openSession` 对不在列表里的 id 会抛 `sessions.retain: unknown session`。
       * 因此先 `sessions.refresh()` 重拉一次，再重试打开直到成功或超时。
       * @param {string} newId 新会话 id
       * @returns {Promise<boolean>} 是否已切过去
       */
      const openCarrySession = async (newId) => {
        const sessions = resolve('sessions')
        if (sessions !== undefined && typeof sessions.refresh === 'function') {
          try {
            await sessions.refresh()
          } catch {
            // 刷新失败仍让下面的打开重试兜底（宿主可能已把会话推入列表）。
          }
        }
        const uiWorkspace = resolve('uiWorkspace')
        if (uiWorkspace === undefined || typeof uiWorkspace.openSession !== 'function') return false
        const deadline = Date.now() + 6000
        for (;;) {
          try {
            uiWorkspace.openSession(newId)
            return true
          } catch {
            if (Date.now() >= deadline) return false
            await new Promise(done => globalThis.setTimeout(done, 120))
          }
        }
      }

      /**
       * 执行 `/carry`；传了 seq 时保留到该 surface 节点为止（`/carry --to <seq>`）。
       * 成功后把界面切到新会话，自动切换失败时在结果文本里注明。
       * @param {string} sessionId 源会话 id
       * @param {number | undefined} seq 截止位置的 surface 节点 seq（不含时复制全部保留段）
       * @returns {Promise<unknown>} 命令结果
       */
      const runCarry = async (sessionId, seq) => {
        const commandLine = seq === undefined ? '/carry' : `/carry --to ${seq}`
        const outcome = await executeCommand(sessionId, commandLine)
        const text = typeof outcome?.text === 'string' ? outcome.text : ''
        const match = CARRY_SESSION_ID.exec(text)
        if (match === null) return outcome
        const opened = await openCarrySession(match[0])
        if (opened) return outcome
        return { ...outcome, text: `${text}（未能自动切换，请从侧边栏打开新会话）` }
      }

      const runFloor = (sessionId, args) => runCommand(sessionId, args)

      // 手敲 /carry 走客户端命令服务，没有按钮回调的自动切换；命令成功后这里
      // 重拉一次会话列表，新会话才会出现在侧栏（当前视图保持不变）。
      ctx.effect(() => ctx.on('command/executed', (_sessionId, name, result) => {
        if (name !== 'carry' || result?.kind !== 'success') return
        const text = typeof result?.text === 'string' ? result.text : ''
        if (!CARRY_SESSION_ID.test(text)) return
        const sessions = resolve('sessions')
        if (sessions === undefined || typeof sessions.refresh !== 'function') return
        void Promise.resolve(sessions.refresh()).catch(() => {})
      }), `${NS}: refresh session list after /carry`)

      ctx.effect(() => slots.inject('conversation.chat.assistant-actions', () => slots.register({
        name: 'conversation.chat.assistant-actions',
        id: `${NS}.action`,
        order: 60,
        inject: () => ({ runExcerpt, runFloor, runCarry }),
      }, ExcerptActions)), `${NS}: assistant action`)

      ctx.effect(() => slots.inject('shell.overlay', () => slots.register({
        name: 'shell.overlay',
        id: `${NS}.toast`,
        order: 80,
      }, NoticeToast)), `${NS}: toast`)

      ctx.effect(() => slots.inject('conversation.session.header.utilities', () => slots.register({
        name: 'conversation.session.header.utilities',
        id: `${NS}.header`,
        order: 60,
        inject: () => ({ runCommand }),
      }, HeaderControls)), `${NS}: header controls`)

      // `/excerpt` 命令专属命令行渲染：成功截断显示独立提示条，其它 excerpt 命令保持中性命令行。
      // 只占 commandview 的 excerpt key，不覆盖宿主的 compaction 节点渲染器（那是所有压缩共用的）。
      ctx.effect(() => slots.inject('conversation.chat.commandview', () => slots.register({
        name: 'conversation.chat.commandview',
        key: 'excerpt',
      }, ExcerptCommandRow)), `${NS}: excerpt command marker`)

      // 过程组默认折叠时，commandview 提示条不在无障碍/视觉呈现里；输入框下方
      // 常驻摘要保证成功截断后的「上下文已截断」始终可见。
      ctx.effect(() => slots.inject('conversation.composer.dock', () => slots.register({
        name: 'conversation.composer.dock',
        id: `${NS}.notice`,
        order: 20,
      }, ExcerptDockNotice)), `${NS}: truncation dock notice`)

      // 方案 A：已完成回合 footer 里的边界标记。seq 匹配收尾回答；
      // floor.at 与截断 endSeq 分别来自宿主事件源里的权威记录。
      ctx.effect(() => slots.inject('conversation.chat.turnTail', () => slots.register({
        name: 'conversation.chat.turnTail',
        id: `${NS}.boundary`,
        order: 50,
        inject: (sessionId) => {
          const sessions = resolve('sessions')
          let source
          try {
            source = sessions?.binding?.(sessionId)?.eventSource
          } catch {
            source = undefined
          }
          if (source === undefined || source === null
            || typeof source.getSnapshot !== 'function' || typeof source.subscribe !== 'function') return {}
          return {
            subscribeBoundary: listener => source.subscribe(listener),
            readBoundary: () => readExcerptBoundary(source),
          }
        },
      }, ExcerptBoundary)), `${NS}: turn tail boundary`)

      ctx.effect(() => slots.inject('conversation.chat.turnTail', () => slots.register({
        name: 'conversation.chat.turnTail',
        id: `${NS}.badge`,
        order: 60,
      }, TruncateBadge)), `${NS}: turn tail badge`)
    }

    return { name: NS, inject: ['slots', 'remote', 'remote.commands'], apply }
  },
})
