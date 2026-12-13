/**
 * 会话节选 — 截断上限模型（纯函数）。
 *
 * 上限的含义是「保留到哪个节点为止」：截断区间从上限的下一个 surface 节点开始。
 * 它随会话持久化，写在日志的 `plugin:session-excerpt/floor` 记录里——这类记录
 * 不进模型可见面，fork 与 resume 会原样带走，卸载插件也不会影响日志其余部分。
 */

/** 插件日志记录类型名。前缀 `plugin:` 是宿主规定的实验记录命名空间。 */
export const FLOOR_RECORD_TYPE = 'plugin:session-excerpt/floor'

/** 默认上限：保留系统提示词、截断其后全部，与旧版行为完全一致。 */
export const DEFAULT_FLOOR = Object.freeze({ kind: 'system' })

/**
 * 把记录载荷归一化为上限对象。
 *
 * 读取端必须容忍任意历史载荷：记录可能来自旧版本、被外部改坏、或根本不是本插件的。
 * 无法识别时返回 undefined，由调用方跳过该条，而不是抛错中断整次读取。
 * @param {unknown} data 记录载荷
 * @returns {{ kind: 'system' } | { kind: 'prompt' } | { kind: 'at', seq: number } | undefined} 归一化上限
 */
export function normalizeFloor(data) {
  if (data === null || typeof data !== 'object') return undefined
  const payload = /** @type {Record<string, unknown>} */ (data)
  if (payload.kind === 'system') return { kind: 'system' }
  if (payload.kind === 'prompt') return { kind: 'prompt' }
  if (payload.kind !== 'at') return undefined
  const seq = payload.seq
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return undefined
  return { kind: 'at', seq }
}

/**
 * 取日志里最后一次设置的上限。
 *
 * 倒序扫描，命中第一条合法记录即返回；没有合法记录时返回默认值。
 * 倒序是因为「后写覆盖先写」，把最新一条视为生效值。
 * @param {readonly any[]} events 会话事件数组，下标即 seq
 * @param {(event: any) => ({ type: string, data: unknown } | undefined)} readRecord 插件记录读取器
 * @returns {{ kind: 'system' } | { kind: 'prompt' } | { kind: 'at', seq: number }} 生效上限
 */
export function latestFloor(events, readRecord) {
  if (!Array.isArray(events) || typeof readRecord !== 'function') return { ...DEFAULT_FLOOR }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const record = readRecord(events[i])
    if (record === undefined || record === null || record.type !== FLOOR_RECORD_TYPE) continue
    const floor = normalizeFloor(record.data)
    if (floor !== undefined) return floor
  }
  return { ...DEFAULT_FLOOR }
}

/**
 * 上限的稳定文本形式，用于命令输出与错误信息。
 * @param {{ kind?: string, seq?: number }} floor 上限
 * @returns {string} `system` / `prompt` / `at:<seq>`
 */
export function describeFloor(floor) {
  if (floor?.kind === 'system') return 'system'
  if (floor?.kind === 'prompt') return 'prompt'
  return `at:${floor?.seq}`
}

/**
 * 解析 `--floor` 的取值。
 * @param {string} text 取值文本
 * @returns {{ floor: object } | { error: string }} 解析结果
 */
export function parseFloorArg(text) {
  const usage = '截断上限只能是 system、prompt 或 at:<seq>。'
  if (text === 'system') return { floor: { kind: 'system' } }
  if (text === 'prompt') return { floor: { kind: 'prompt' } }
  const match = /^at:(\d+)$/u.exec(text)
  if (match === null) return { error: usage }
  const seq = Number(match[1])
  if (!Number.isSafeInteger(seq) || seq < 0) return { error: usage }
  return { floor: { kind: 'at', seq } }
}

/**
 * 把上限写进会话日志。
 *
 * `appendPluginRecord` 来自 `@deepseek-ai/dsh-session`，是宿主唯一的插件记录入口；
 * 它缺失时不静默成功，而是抛错让调用方把「未持久化」如实告诉用户。
 * @param {object} session 会话
 * @param {object} floor 上限
 * @param {{ appendPluginRecord: Function } | undefined} api 宿主记录 API
 * @returns {number} 记录所在 seq
 * @throws {Error} 宿主 API 不可用时
 */
export function writeFloorRecord(session, floor, api) {
  if (api === undefined || api === null || typeof api.appendPluginRecord !== 'function') {
    throw new Error('截断上限无法持久化：宿主未提供 appendPluginRecord（@deepseek-ai/dsh-session 不可用）。')
  }
  return api.appendPluginRecord(session, FLOOR_RECORD_TYPE, floor)
}

/** 系统提示词的 surface 节点类型。 */
const SYSTEM_TYPE = 'system/message'

/**
 * 判定一个 surface 节点是否为工作区指令注入。
 * @param {{ type?: string, data?: any } | undefined} event 节点事件
 * @returns {boolean} 是工作区指令时为 true
 */
export function isInstructionNode(event) {
  return event !== undefined
    && event.type === 'user/message'
    && event.data?.source?.kind === 'agent-instructions'
}

/**
 * 找出 surface 上工作区指令注入的首尾下标。
 * @param {readonly number[]} nodes surface 节点 seq
 * @param {(seq: number) => ({ type?: string, data?: any } | undefined)} eventAt 按 seq 读事件
 * @returns {{ first: number, last: number } | null} 区间，未注入时为 null
 */
export function findInstructionSpan(nodes, eventAt) {
  let first = -1
  let last = -1
  for (let i = 0; i < nodes.length; i += 1) {
    if (!isInstructionNode(eventAt(nodes[i]))) continue
    if (first === -1) first = i
    last = i
  }
  return first === -1 ? null : { first, last }
}

/**
 * 把上限解析为 surface 下标（该下标的节点是最后一个被保留的节点）。
 *
 * 三种失败都不能退回默认值——那会让用户以为设置生效了：
 * - 多个 `system/message`：in-history 路由，前缀截断会留下过期提示词；
 * - `prompt` 档但会话从未注入工作区指令；
 * - `at` 档指向的消息已经不在可见上下文里。
 * @param {{ floor: object, nodes: readonly number[], eventAt: (seq: number) => ({ type?: string, data?: any } | undefined) }} input 解析输入
 * @returns {{ index: number, span?: { first: number, last: number } } | { error: string }} 结果
 */
export function resolveFloorIndex(input) {
  const { floor, nodes, eventAt } = input
  if (!Array.isArray(nodes) || nodes.length === 0) return { error: '当前上下文为空。' }

  const systemIndexes = []
  for (let i = 0; i < nodes.length; i += 1) {
    if (eventAt(nodes[i])?.type === SYSTEM_TYPE) systemIndexes.push(i)
  }
  if (systemIndexes.length > 1) {
    return {
      error: '当前路由把系统提示词追加在历史中间（in-history），此时截断会留下过期提示词。'
        + '请先 /compact 或换回原地替换的路由，再截断。',
    }
  }

  if (floor?.kind === 'system') {
    if (systemIndexes.length === 0) return { error: '找不到系统提示词节点，无法把上限设在它之后。' }
    return { index: systemIndexes[0] }
  }

  if (floor?.kind === 'prompt') {
    const span = findInstructionSpan(nodes, eventAt)
    if (span === null) {
      return { error: '当前会话没有注入工作区指令（AGENTS.md 一类），无法把上限设在它之后。' }
    }
    return { index: span.first, span }
  }

  const index = nodes.indexOf(floor?.seq)
  if (index === -1) {
    return { error: `上限指向的消息（seq ${floor?.seq}）已不在可见上下文中，请重新设置上限。` }
  }
  return { index }
}