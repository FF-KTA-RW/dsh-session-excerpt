/**
 * 会话延续重组 — 纯函数：把当前保留的 surface 重建为新会话的 seed 事件。
 *
 * 只读哪些节点、复制哪些字段、如何重编号都在这里决定；写会话（sessionData /
 * agents / workspace）由 index.js 的 runCarry 负责。本模块不 import 任何 DSH 包，
 * 纯 Node 下即可单测。
 */

import { randomBytes, randomUUID } from 'node:crypto'

/** carry 记录的类型名（写在新会话日志尾部，不进模型上下文）。 */
export const CARRY_RECORD_TYPE = 'plugin:session-excerpt/carry'

/** 新会话标题后缀。 */
export const CARRY_TITLE_SUFFIX = '（延续重组）'

/** `/carry` 参数用法文本。 */
export const CARRY_USAGE = '用法：/carry [--to <seq>]（--to 表示保留到该 surface 节点为止，含该节点；不带参数则复制当前全部保留段）。'

/** seed 构建失败（没有可延续的对话、片段全残缺等）。 */
export class CarrySeedError extends Error {}

/**
 * 由原会话标题得到新会话标题；原标题为空时返回 undefined（让宿主自动起名，不写 title 事件）。
 * @param {unknown} sourceTitle 原标题
 * @returns {string | undefined} 最终标题
 */
export function carryTitle(sourceTitle) {
  const base = typeof sourceTitle === 'string' ? sourceTitle.trim() : ''
  return base === '' ? undefined : `${base}${CARRY_TITLE_SUFFIX}`
}

/**
 * 取工具结果对应的调用 id。
 * @param {any} event tool/result 事件
 * @returns {string | undefined} callId
 */
export function toolCallIdOf(event) {
  const data = event?.data ?? event
  return data?.message?.toolCallId ?? data?.message?.source?.callId
}

/**
 * 解析 `/carry` 的参数。
 *
 * 支持两种写法：无参数（复制当前全部保留段）与 `--to <seq>`（保留到该 surface 节点为止，含它）。
 * 其余写法（缺值、非数字、负数、小数、多余参数、重复 flag）一律按用法错误拒绝。
 * @param {unknown} rawInput 指令参数原文
 * @returns {{ cutoffSeq: number | undefined } | { error: string }} 解析结果
 */
export function parseCarryArgs(rawInput) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (text === '') return { cutoffSeq: undefined }
  const parts = text.split(/\s+/u)
  if (parts.length === 2 && parts[0] === '--to' && /^\d+$/u.test(parts[1])) {
    const seq = Number(parts[1])
    if (Number.isSafeInteger(seq)) return { cutoffSeq: seq }
  }
  return { error: CARRY_USAGE }
}

/**
 * 把当前 surface 上保留的对话与工具调用重建为新会话的 seed 事件。
 *
 * 规则：
 * - 只取 `user/message`（`source.kind === 'user'` 或缺省）、`assistant/message`、`tool/result`；
 *   系统提示词、工作区指令、时间/技能等注入消息、截断检查点一律不复制；
 * - 按原 turn 分组后连续重编号，组内 step 从 1 重排；助手消息的 `stream` 置空；
 * - 工具调用按 callId 在组内配对：无效块删除、结果需在助手消息之后；全无效的助手消息与
 *   孤儿结果丢弃并计入 `dropped`；
 * - 消息 id 与工具调用 id 全部换新（附件引用、meta、error、usage 等原样保留）；
 * - 时间向已写最大值钳制为非递减；结构事件沿用当前时间；
 * - 第一回合第一个 step 里放空内容的 system 头（resume 时由宿主替换）与可选的 session/title；
 * - 末尾写 `plugin:session-excerpt/carry` 记录（ignorable），保存源会话 id。
 * - 可选 `cutoffSeq`：只取当前 surface 上直到该节点（含它）为止的节点；节点必须还在当前可见
 *   surface 里，否则报错。跨过截止点的工具调用块/结果按上面的配对规则丢弃并计入 `dropped`。
 * @param {{ nodes: readonly number[], events: readonly any[], sourceSessionId?: string, title?: string,
 *   cutoffSeq?: number, createMessageId?: () => string, createCallId?: () => string }} input 输入
 * @returns {{ events: any[], title: string | undefined, kept: number, dropped: number, turns: number }} seed 与统计
 */
export function buildCarrySeed(input) {
  const { nodes, events, sourceSessionId } = input ?? {}
  if (!Array.isArray(nodes) || !Array.isArray(events)) throw new TypeError('buildCarrySeed 需要 nodes 与 events 数组')
  const createMessageId = typeof input.createMessageId === 'function' ? input.createMessageId : () => randomUUID()
  const createCallId = typeof input.createCallId === 'function' ? input.createCallId : () => `call_${randomBytes(12).toString('hex')}`
  const title = typeof input.title === 'string' && input.title !== '' ? input.title : undefined

  // 截止位置：必须还在当前 surface 上；只保留它（含）之前的节点，后续过滤/配对/重排照旧。
  let surfaceNodes = nodes
  if (input.cutoffSeq !== undefined) {
    if (!Number.isSafeInteger(input.cutoffSeq) || input.cutoffSeq < 0) {
      throw new CarrySeedError(`无效的延续重组截止位置：${String(input.cutoffSeq)}。`)
    }
    const cutoffIndex = nodes.indexOf(input.cutoffSeq)
    if (cutoffIndex === -1) {
      throw new CarrySeedError(`延续重组截止位置（seq ${input.cutoffSeq}）不在当前可见上下文中，请重新选择。`)
    }
    surfaceNodes = nodes.slice(0, cutoffIndex + 1)
  }

  // 每个 seq 所属的回合（该 seq 之前最近一个 turn/start）。
  const turnAt = new Array(events.length)
  let current
  for (let i = 0; i < events.length; i += 1) {
    const e = events[i]
    if (e?.type === 'turn/start' && typeof e.data?.turn === 'number') current = e.data.turn
    turnAt[i] = current
  }

  // 1. 候选：surface 顺序上的对话节点。
  const candidates = []
  for (const seq of surfaceNodes) {
    const event = events[seq]
    if (event === undefined || event === null) continue
    if (event.type === 'user/message') {
      const kind = event.data?.source?.kind
      if (kind !== undefined && kind !== 'user') continue
    } else if (event.type !== 'assistant/message' && event.type !== 'tool/result') continue
    candidates.push({ seq, order: candidates.length, event })
  }
  if (candidates.length === 0) throw new CarrySeedError('当前上下文里没有可延续的对话。')

  // 2. 按原 turn 分组（连续且同 turn 的归一组；没有 turn 的单独成组）。
  const groups = []
  for (const candidate of candidates) {
    const turn = typeof candidate.event.data?.turn === 'number' ? candidate.event.data.turn : turnAt[candidate.seq]
    const last = groups.at(-1)
    if (last !== undefined && turn !== undefined && last.turn === turn) last.items.push(candidate)
    else groups.push({ turn, items: [candidate] })
  }

  const out = []
  let lastTime = 0
  const stamp = (time) => {
    const candidate = Number.isFinite(time) ? time : lastTime
    lastTime = Math.max(lastTime, candidate)
    return lastTime
  }
  const push = (event, time) => { out.push({ ...event, seq: out.length, time: stamp(time) }) }

  let turnNumber = 0
  let keptCount = 0
  let droppedCount = 0

  for (const group of groups) {
    // 3. 工具调用配对。
    const results = new Map()
    for (const item of group.items) {
      if (item.event.type !== 'tool/result') continue
      const id = toolCallIdOf(item.event)
      if (typeof id === 'string' && !results.has(id)) results.set(id, item)
    }
    const claimed = new Set()
    const assistantContent = new Map()
    let dropped = 0
    for (const item of group.items) {
      if (item.event.type !== 'assistant/message') continue
      const content = Array.isArray(item.event.data?.message?.content) ? item.event.data.message.content : []
      const next = []
      let invalid = 0
      for (const block of content) {
        if (block?.type !== 'tool-call') { next.push(block); continue }
        const result = typeof block.id === 'string' ? results.get(block.id) : undefined
        if (result !== undefined && result.order > item.order && !claimed.has(block.id)) {
          next.push(block)
          claimed.add(block.id)
        } else invalid += 1
      }
      if (next.length === 0) { dropped += 1; continue }
      dropped += invalid
      assistantContent.set(item, next)
    }
    const kept = []
    for (const item of group.items) {
      const type = item.event.type
      if (type === 'assistant/message') { if (assistantContent.has(item)) kept.push(item) }
      else if (type === 'user/message') kept.push(item)
      else if (type === 'tool/result') {
        const id = toolCallIdOf(item.event)
        if (typeof id === 'string' && claimed.has(id) && results.get(id) === item) kept.push(item)
        else dropped += 1
      }
    }
    droppedCount += dropped
    if (kept.length === 0) continue

    // 4. 逐回合逐步骤写出。
    turnNumber += 1
    const turn = turnNumber
    let step = 0
    let open = false
    let hasAssistant = false
    const calls = new Map()
    const startStep = (time) => {
      step += 1
      open = true
      hasAssistant = false
      push({ type: 'step/start', data: { turn, step } }, time)
      if (turn === 1 && step === 1) {
        // 空 system 头：resume 时宿主用真实提示词原地替换它，而不是在历史后追加 system。
        push({
          type: 'system/message',
          data: { turn: 1, step: 1, message: { id: createMessageId(), role: 'system', content: [], source: { kind: 'system-prompt' } } },
          surfaceOp: 'append',
        }, undefined)
        if (title !== undefined) {
          push({ type: 'session/title', data: { title, messageSeqs: [], source: { kind: 'user' } } }, undefined)
        }
      }
    }
    const closeStep = () => {
      if (!open) return
      push({ type: 'step/end', data: { turn, step } }, undefined)
      open = false
    }
    push({ type: 'turn/start', data: { turn } }, kept[0].event.time)
    for (const item of kept) {
      const event = item.event
      if (event.type === 'user/message') {
        if (!open || hasAssistant) { closeStep(); startStep(event.time) }
        push({ type: 'user/message', data: { ...event.data, id: createMessageId() }, surfaceOp: 'append' }, event.time)
      } else if (event.type === 'assistant/message') {
        if (!open || hasAssistant) { closeStep(); startStep(event.time) }
        const content = assistantContent.get(item)
        const messageId = createMessageId()
        // 先分配新 call id 与它们将落到的 seq（紧跟在助手消息后逐条写出），
        // 再写助手消息，最后逐条 push tool/call；这样内容块 id、tool/call 与 result 引用一致。
        const assistantSeq = out.length
        const mappedContent = []
        let nextSeq = assistantSeq + 1
        for (const block of content) {
          if (block?.type !== 'tool-call') { mappedContent.push(block); continue }
          const callId = createCallId()
          calls.set(block.id, { callId, seq: nextSeq })
          nextSeq += 1
          mappedContent.push({ ...block, id: callId })
        }
        const message = { ...event.data.message, id: messageId, content: mappedContent }
        push({ type: 'assistant/message', data: { ...event.data, turn, step, message, stream: [] }, surfaceOp: 'append' }, event.time)
        for (const block of mappedContent) {
          if (block?.type !== 'tool-call') continue
          push({ type: 'tool/call', data: { turn, step, callId: block.id, name: block.name, arguments: block.arguments } }, event.time)
        }
        hasAssistant = true
      } else if (event.type === 'tool/result') {
        if (!open) startStep(event.time)
        const mapped = calls.get(toolCallIdOf(event))
        if (mapped === undefined) continue
        const message = { ...event.data.message, id: createMessageId(), toolCallId: mapped.callId }
        if (message.source !== null && typeof message.source === 'object') message.source = { ...message.source, callId: mapped.callId }
        push({
          type: 'tool/result',
          data: { ...event.data, turn, step, message },
          sourceEventSeqs: [mapped.seq],
          surfaceOp: 'append',
        }, event.time)
      }
    }
    closeStep()
    push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } }, undefined)
    keptCount += kept.length
  }

  if (turnNumber === 0) throw new CarrySeedError('当前上下文里的对话片段都不完整，无法延续重组。')
  if (typeof sourceSessionId === 'string' && sourceSessionId !== '') {
    push({ type: CARRY_RECORD_TYPE, data: { sourceSessionId }, ignorable: true }, undefined)
  }
  return { events: out, title, kept: keptCount, dropped: droppedCount, turns: turnNumber }
}
