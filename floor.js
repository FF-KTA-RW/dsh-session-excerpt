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
