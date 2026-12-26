/**
 * 会话截断 — 截断事务（Host 侧）。
 *
 * 截断不删除任何日志：它往日志追加一条带 `surfaceOp.replace` 的 `user/message`，
 * 让被覆盖的节点退出模型可见面（surface），但原文仍留在 append-only 日志里。
 * 这套写法与 `dsh-compaction-basic` 完全一致，属于宿主已反复验证的生产路径。
 *
 * 同时写入 `compaction/start` … `compaction/end` 这一对事件：
 * - 这对事件是宿主的压缩锁，因此写入后任何失败路径都必须补写 end，
 *   否则会话会被永久锁在「压缩进行中」；
 * - 事件带 `sourceCommandId`，属于命令触发的压缩：DSH 0.3.0-rc.4 的聊天视图
 *   不会为它们渲染压缩折叠行，可见的「上下文已截断」提示条由 client.js 的
 *   `conversation.chat.commandview`（key `excerpt`）渲染。
 */

import { randomUUID } from 'node:crypto'
import { TRUNCATE_SUMMARY_PREFIX, isTruncateSummary } from './marker.js'

/** 写入 summary 的来源标识，用于在日志摘要里识别本插件。 */
const PROVIDER_LABEL = 'session-excerpt'

/**
 * 把事件毫秒时间格式化为写入检查点的本地 `YYYY-MM-DD HH:mm:ss`。
 * 缺失或非法时间返回 `未知`，不让文本带上 `NaN`/`Invalid Date`。
 * @param {unknown} ms 毫秒时间戳
 * @returns {string} 本地时间或 `未知`
 */
export function formatCheckpointTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '未知'
  const date = new Date(ms)
  if (!Number.isFinite(date.getTime())) return '未知'
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * 构造写进 summary 的说明文本（同时作为替换检查点消息的正文）。
 * @param {number} count 被截断的节点数
 * @param {number} tokens 被截断内容的估算 token 数
 * @param {{ startSeq: number, endSeq: number, startTime?: unknown, endTime?: unknown }} [coverage]
 *   本次 replace 覆盖的首尾 surface seq 及它们的事件时间；省略时保持旧文案
 * @returns {string} 说明文本
 */
export function buildTruncateText(count, tokens, coverage) {
  let scope = ''
  if (coverage !== undefined && coverage !== null) {
    const { startSeq, endSeq } = coverage
    if (!Number.isSafeInteger(startSeq) || startSeq < 0
      || !Number.isSafeInteger(endSeq) || endSeq < startSeq) {
      throw new Error('buildTruncateText: coverage 需要合法的 startSeq/endSeq')
    }
    const seqRange = startSeq === endSeq ? `seq ${startSeq}` : `seq ${startSeq}–${endSeq}`
    scope = `范围：${seqRange}，本地时间 ${formatCheckpointTime(coverage.startTime)} 至 ${formatCheckpointTime(coverage.endTime)}。`
  }
  return `${TRUNCATE_SUMMARY_PREFIX}更早的 ${count} 条内容已从上下文截断以节省 token（约 ${tokens} tokens）。`
    + scope
    + '完整记录仍保存在本地，需要时可调用 session_excerpt_recall 工具按需查回。'
}

/**
 * 在一个同步段内完成截断的四处写入。
 *
 * 调用方必须保证 `range` 来自 {@link selectTruncateRange}（端点已在 surface 上且平衡），
 * 且会话当前没有未闭合的回合。本函数内部不让出事件循环，因此不会与其它写入交错。
 * @param {{
 *   session: { append: Function },
 *   range: { start: number, end: number, shadowedSeqs: readonly number[] },
 *   shadowedTokenCount: number,
 *   sourceCommandId?: string,
 * }} input 截断目标
 * @returns {{ compactionId: string, startSeq: number, summarySeq: number, checkpointSeq: number, endSeq: number, shadowedSeqs: number[], shadowedTokenCount: number, text: string }}
 * @throws 任一写入失败时抛出；锁一定会被 end 事件释放
 */
export function truncateSession(input) {
  const { session, range, shadowedTokenCount, sourceCommandId, trailingInstruction } = input
  const compactionId = randomUUID()
  const rangeStartEvent = typeof session.eventAt === 'function' ? session.eventAt(range.start) : undefined
  const rangeEndEvent = typeof session.eventAt === 'function' ? session.eventAt(range.end) : undefined
  const text = buildTruncateText(range.shadowedSeqs.length, shadowedTokenCount, {
    startSeq: range.start,
    endSeq: range.end,
    startTime: rangeStartEvent?.time,
    endTime: rangeEndEvent?.time,
  })
  const lifecycle = {
    compactionId,
    ...sourceCommandId === undefined ? {} : { sourceCommandId },
    turn: null,
  }
  const correlation = sourceCommandId === undefined ? {} : { sourceCommandId }

  const startEvent = session.append('compaction/start', lifecycle)
  let closed = false
  try {
    const summaryEvent = session.append('compaction/summary', {
      ...lifecycle,
      summary: [{ type: 'text', text }],
      shadowedRange: { start: range.start, end: range.end },
      shadowedSeqs: [...range.shadowedSeqs],
      shadowedTokenCount,
      provider: PROVIDER_LABEL,
      model: PROVIDER_LABEL,
    })

    // 这条替换消息是模型真正看到的检查点；source 必须带 compact-checkpoint 标记，
    // 否则客户端会把它当成系统提示词的替换事件，认领后渲染为空。
    const checkpoint = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'compact-checkpoint', compactionId, ...correlation },
    }
    const checkpointEvent = session.append('user/message', checkpoint, {
      surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
      // 必须覆盖全部被覆盖节点，否则 dsh-session 直接拒绝这次写入。
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...range.shadowedSeqs],
    })

    // 锚点之后的指令更新：截断会把它们一并移出上下文，但内容不能丢。
    // 追加在检查点之后（都落在被替换的区域内），保留段字节不变，前缀缓存不受影响。
    // `changes` 必须带最新 digest，否则 `dsh-agent-instructions` 会认为可见状态过期，
    // 下一轮再注入一份全文，前面的努力白费。
    let instructionSeq
    if (trailingInstruction !== undefined) {
      const appended = session.append('user/message', {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: trailingInstruction.text }],
        source: {
          kind: 'agent-instructions',
          form: 'instructions',
          changes: trailingInstruction.changes,
        },
      }, { surfaceOp: 'append' })
      instructionSeq = appended.seq
    }

    const endEvent = session.append('compaction/end', lifecycle)
    closed = true
    return {
      compactionId,
      startSeq: startEvent.seq,
      summarySeq: summaryEvent.seq,
      checkpointSeq: checkpointEvent.seq,
      instructionSeq,
      endSeq: endEvent.seq,
      shadowedSeqs: [...range.shadowedSeqs],
      shadowedTokenCount,
      text,
    }
  } catch (error) {
    if (!closed) {
      // 释放压缩锁；这里再失败也无可挽回，吞掉以免掩盖原始错误。
      try {
        session.append('compaction/end', { ...lifecycle, error: describeError(error) })
      } catch {
        // 原始错误更重要。
      }
    }
    throw error
  }
}

/**
 * 判断一个事件是否本插件写入的截断检查点。
 *
 * 用于阻止「对上一次的检查点再截一次」这种无意义的叠加：那种操作只会把旧标记
 * 再覆盖一遍，不产生任何新的节省。判别依据是检查点正文带了本插件前缀——
 * 宿主自己的压缩检查点同样带 `compact-checkpoint` 来源，但正文格式不同。
 * @param {{ type?: string, surfaceOp?: unknown, data?: any } | undefined} event 会话事件
 * @returns {boolean} 是本插件检查点时为 true
 */
export function isTruncateCheckpointEvent(event) {
  if (event === undefined || event.type !== 'user/message') return false
  if (event.surfaceOp === undefined || event.surfaceOp === 'append') return false
  if (event.data?.source?.kind !== 'compact-checkpoint') return false
  const content = event.data.content
  if (!Array.isArray(content)) return false
  const text = content.map(block => (block?.type === 'text' ? block.text : '')).join('')
  return isTruncateSummary(text)
}

/**
 * 把任意抛出值渲染成单行说明。
 * @param {unknown} error 抛出值
 * @returns {string} 单行说明
 */
export function describeError(error) {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return 'unknown error'
  }
}

/**
 * 找出当前未闭合的回合编号。
 *
 * 截断只在空闲时允许：回合进行中截断会与流式写入竞争 surface。
 * @param {{ seq: number, eventAt: (seq: number) => ({ type?: string, data?: any } | undefined) }} session 会话
 * @returns {number | null} 未闭合回合的编号，空闲时为 null
 */
export function findOpenTurn(session) {
  const total = typeof session.seq === 'number' ? session.seq : 0
  for (let seq = total - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    if (event.type === 'turn/start') return event.data?.turn ?? 0
    if (event.type === 'turn/end') return null
  }
  return null
}

/**
 * 判断宿主的压缩锁是否已激活（存在未配对的 `compaction/start`）。
 *
 * 与 `dsh-compaction-basic` 相同的判定：`session/end-seed` 之后的开标记属于
 * 已结束的生命周期，不算占用。
 * @param {{ seq: number, eventAt: (seq: number) => ({ type?: string, data?: any } | undefined) }} session 会话
 * @returns {boolean} 锁已被占用时为 true
 */
export function isCompactionLocked(session) {
  const total = typeof session.seq === 'number' ? session.seq : 0
  let openStart = undefined
  let seedSeq = undefined
  for (let seq = total - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    if (event.type === 'session/end-seed' && seedSeq === undefined) seedSeq = seq
    if (event.type === 'compaction/start') {
      openStart = seq
      break
    }
    if (event.type === 'compaction/end') break
  }
  if (openStart === undefined) return false
  return seedSeq === undefined || seedSeq < openStart
}
/**
 * 用一个新事件原地替换 surface 上的单个节点。
 *
 * 只替换单节点的 `replace` 是宿主支持的原子操作；截断流程用它把合并后的
 * 工作区指令写到基线的位置，而不改变其余节点的顺序。
 *
 * **`sourceEventSeqs` 必须列出每一个被覆盖的节点**：宿主的 surface 契约要求替换
 * 型事件完整申报它覆盖了谁，漏一个就整条拒绝（`surface replace: sourceEventSeqs
 * must include every shadowed surface node`）。单节点替换因此申报 `[seq]` 自己。
 * @param {{ append: Function }} session 会话
 * @param {string} type 事件类型（surface 事件）
 * @param {any} data 新事件载荷
 * @param {number} seq 被替换节点的 seq
 * @returns {{ seq: number }} 新事件
 */
export function rewriteSurfaceNode(session, type, data, seq) {
  return session.append(type, data, {
    surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
    sourceEventSeqs: [seq],
  })
}
