/**
 * 会话节选 — 截断上限模型（纯函数）。
 *
 * 上限由两个正交设定构成：
 * - `keepPrompt`：是否把重复注入的用户提示词合并成一份（开关，默认开）；
 * - `at`：可选的锚点，表示「保留到哪条消息」，显示用的 `turn` 一并记下。
 *
 * 系统提示词永远保留，因此没有对应选项——那是默认行为，不是可选项。
 * 记录写在日志的 `plugin:session-excerpt/floor` 里：不进模型可见面，fork 与
 * resume 会原样带走。
 */

/** 插件日志记录类型名。前缀 `plugin:` 是宿主规定的实验记录命名空间。 */
export const FLOOR_RECORD_TYPE = 'plugin:session-excerpt/floor'

/** 默认上限：合并并保护用户提示词，不设锚点。 */
export const DEFAULT_FLOOR = Object.freeze({ keepPrompt: true, at: undefined, turn: undefined })

/**
 * 取一个非负整数，非法返回 undefined。
 * @param {unknown} value 原值
 * @returns {number | undefined} 合法值或 undefined
 */
function nonNegativeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * 把记录载荷归一化为新形状。
 *
 * 必须兼容 0.2.0 的三态记录（`{kind:'system'|'prompt'|'at'}`）：升级后旧会话的上限
 * 不能丢，否则用户会发现「我设的东西没了」。旧形状的映射是：
 * `system` → 不合并；`prompt` → 合并；`at` → 合并 + 锚点。
 * @param {unknown} data 记录载荷
 * @returns {{ keepPrompt: boolean, at: number | undefined, turn: number | undefined } | undefined}
 */
export function normalizeFloor(data) {
  if (data === null || typeof data !== 'object') return undefined
  const payload = /** @type {Record<string, unknown>} */ (data)

  // 0.2.0 旧形状
  if (payload.kind === 'system') return { keepPrompt: false, at: undefined, turn: undefined }
  if (payload.kind === 'prompt') return { keepPrompt: true, at: undefined, turn: undefined }
  if (payload.kind === 'at') {
    const at = nonNegativeInt(payload.seq)
    if (at === undefined) return undefined
    return { keepPrompt: true, at, turn: nonNegativeInt(payload.turn) }
  }

  // 新形状
  if (typeof payload.keepPrompt !== 'boolean') return undefined
  if (payload.at !== undefined && nonNegativeInt(payload.at) === undefined) return undefined
  if (payload.turn !== undefined && nonNegativeInt(payload.turn) === undefined) return undefined
  return {
    keepPrompt: payload.keepPrompt,
    at: nonNegativeInt(payload.at),
    turn: nonNegativeInt(payload.turn),
  }
}

/**
 * 取日志里最后一次设置的上限。
 * @param {readonly any[]} events 会话事件数组，下标即 seq
 * @param {(event: any) => ({ type: string, data: unknown } | undefined)} readRecord 插件记录读取器
 * @returns {{ keepPrompt: boolean, at: number | undefined, turn: number | undefined }} 生效上限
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
 * @param {{ keepPrompt?: boolean, at?: number, turn?: number }} floor 上限
 * @returns {string} `prompt` / `off` / `at:<seq>` / `at:<seq> (第 N 轮)`
 */
export function describeFloor(floor) {
  if (floor?.at === undefined) return floor?.keepPrompt === false ? 'off' : 'prompt'
  return typeof floor.turn === 'number' ? `at:${floor.at} (第 ${floor.turn} 轮)` : `at:${floor.at}`
}

/**
 * 解析 `--floor` 的取值（0.2.0 语法，保留兼容）。
 * @param {string} text 取值文本
 * @returns {{ floor: object } | { error: string }} 解析结果
 */
export function parseFloorArg(text) {
  const usage = '截断上限只能是 system、prompt 或 at:<seq>。'
  if (text === 'system') return { floor: { keepPrompt: false, at: undefined } }
  if (text === 'prompt') return { floor: { keepPrompt: true, at: undefined } }
  const match = /^at:(\d+)$/u.exec(text)
  if (match === null) return { error: usage }
  const seq = Number(match[1])
  if (!Number.isSafeInteger(seq) || seq < 0) return { error: usage }
  return { floor: { keepPrompt: true, at: seq } }
}

/**
 * 把上限写进会话日志。
 * @param {object} session 会话
 * @param {object} floor 上限
 * @param {{ appendPluginRecord: Function } | undefined} api 宿主记录 API
 * @returns {number} 记录所在 seq
 * @throws {Error} 宿主 API 不可用时
 */
export function writeFloorRecord(session, floor, api) {
  if (api === undefined || api === null || typeof api.appendPluginRecord !== 'function') {
    throw new Error('截断上限无法持久化：宿主未提供 appendPluginRecord（@deepseek-ai/dsh-session-store 与 @deepseek-ai/dsh-session 均不可用）。')
  }
  // 只写有值字段：`undefined` 不是 JSON 可表达的值，宿主会以
  // `carries non-JSON-serializable data` 拒绝整条记录。
  const payload = { keepPrompt: floor?.keepPrompt !== false }
  if (typeof floor?.at === 'number') payload.at = floor.at
  if (typeof floor?.turn === 'number') payload.turn = floor.turn
  return api.appendPluginRecord(session, FLOOR_RECORD_TYPE, payload)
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
 * 把锚点解析为 surface 下标。
 *
 * 设置期与截断期都会调用它：设置期校验可以让用户当场知道「这条已经不在上下文里」，
 * 而不是等到截断时才失败。
 * @param {{ floor: { at?: number }, nodes: readonly number[], eventAt: (seq: number) => ({ type?: string } | undefined) }} input 输入
 * @returns {{ index: number | undefined } | { error: string }} 结果
 */
export function anchorIndexOf(input) {
  const { floor, nodes, eventAt } = input
  if (floor?.at === undefined) return { index: undefined }
  if (!Array.isArray(nodes)) return { error: '当前上下文为空。' }
  const index = nodes.indexOf(floor.at)
  if (index === -1) {
    return { error: `截断上限指向的消息（seq ${floor.at}）不在当前可见上下文中，请重新设置。` }
  }
  if (eventAt(nodes[index])?.type === SYSTEM_TYPE) {
    return { error: '系统提示词是默认保留项，不能作为截断上限。' }
  }
  return { index }
}

/**
 * 把上限解析为截断区间的「最后一个保留节点」下标。
 *
 * 三种情形：
 * - 设了锚点 → 锚点位置（`anchorIndexOf` 负责校验）；
 * - 未设锚点且开关关 → 系统提示词，其后全部可截；
 * - 未设锚点且开关开 → 指令基线的**首位**（后续副本由合并消除）。
 *
 * 多个 `system/message` 表示 in-history 路由：任何前缀截断都会留下过期提示词，
 * 这里明确拒绝，而不是猜。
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

  if (floor?.at !== undefined) {
    return anchorIndexOf({ floor, nodes, eventAt })
  }
  if (floor?.keepPrompt === false) {
    if (systemIndexes.length === 0) return { error: '找不到系统提示词节点，无法把上限设在它之后。' }
    return { index: systemIndexes[0] }
  }

  const span = findInstructionSpan(nodes, eventAt)
  if (span === null) {
    // 开关默认是开的，而很多会话根本没有注入工作区指令。此时「保护用户提示词」
    // 是空操作，必须退回系统提示词——否则默认截断会在这些会话上直接失败。
    if (systemIndexes.length === 0) return { error: '找不到系统提示词节点，无法把上限设在它之后。' }
    return { index: systemIndexes[0] }
  }
  return { index: span.first, span }
}