/**
 * 会话截断 — Client 半侧。
 *
 * 两处入口：
 * 1. `conversation.chat.assistant-actions`：每条已完成回答下方的「截断」按钮，
 *    二次确认后调用宿主命令 `/excerpt --upto <seq>`，与指令共用同一份宿主实现。
 * 2. `conversation.chat.turnTail`：截断所在回合尾部的徽标，用自定义中文文案
 *    补足宿主折叠行标题无法改成「已截断」的缺口。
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
    // 写的是旧前缀，只认新前缀会让那些折叠行的徽标静默消失。
    const LEGACY_TRUNCATE_SUMMARY_PREFIXES = ['[session-rewind] ']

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
`

    /**
     * 判断一个 Chat 节点是否是本插件写入的截断标记。
     * @param {unknown} node Chat 节点
     * @returns {boolean} 命中时为 true
     */
    function isTruncateNode(node) {
      if (node === null || typeof node !== 'object') return false
      if (node.kind !== 'compaction') return false
      const summary = node.data?.summary
      if (typeof summary !== 'string') return false
      return summary.startsWith(TRUNCATE_SUMMARY_PREFIX)
        || LEGACY_TRUNCATE_SUMMARY_PREFIXES.some(prefix => summary.startsWith(prefix))
    }

    /**
     * 确认弹窗（可选 portal）。
     * @param {object} props
     */
    function ConfirmDialog({ onConfirm, onCancel, busy, error }) {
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
        'aria-label': '会话截断确认',
        onClick: stop,
      },
      E('div', { className: 'dsh-truncate-dialog-title' }, '会话截断'),
      E('p', { className: 'dsh-truncate-dialog-body' }, '点击“确定”将截断本条及之前的对话内容。'),
      E('p', { className: 'dsh-truncate-dialog-hint' }, '历史记录仍会保留在本地，只是不再进入模型上下文，需要时可让 AI 查回。'),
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
        }, busy ? '截断中…' : '确定')))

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
        E(TruncateAction, props))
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
      const runCommand = async (sessionId, args) => {
        const result = await ctx.remote.commands.execute(sessionId, `/excerpt ${args}`, [])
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

      const runFloor = (sessionId, args) => runCommand(sessionId, args)

      ctx.effect(() => slots.inject('conversation.chat.assistant-actions', () => slots.register({
        name: 'conversation.chat.assistant-actions',
        id: `${NS}.action`,
        order: 60,
        inject: () => ({ runExcerpt, runFloor }),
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

      ctx.effect(() => slots.inject('conversation.chat.turnTail', () => slots.register({
        name: 'conversation.chat.turnTail',
        id: `${NS}.badge`,
        order: 60,
      }, TruncateBadge)), `${NS}: turn tail badge`)
    }

    return { name: NS, inject: ['slots', 'remote', 'remote.commands'], apply }
  },
})