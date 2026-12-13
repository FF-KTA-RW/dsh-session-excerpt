/**
 * 会话截断 — surface 区间选择（纯函数，无外部依赖）。
 *
 * 只做三件事：把「第几条消息」换算成 surface 节点 seq、避开 system prompt、
 * 把端点退到不会拆散工具调用配对的平衡切点。真正的写入在 truncate.js。
 */

import { parseFloorArg } from './floor.js'

/** 被 system prompt 保护的节点类型：surface 首个该类型节点永远不进截断区间。 */
const SYSTEM_TYPE = 'system/message'

/**
 * 按 surface 顺序计算每个切点的工具调用配对平衡。
 *
 * 切点 `i` 表示「第 i 个节点之前」，共 N+1 个切点；只有 in-progress 工具调用
 * 计数为 0 的切点才是平衡切点，在此处截断才不会把一次 tool/call 与它的
 * tool/result 拆到两侧。
 * @param {readonly number[]} nodes 当前 surface 节点 seq，按模型可见顺序
 * @param {(seq: number) => { type?: string, data?: any } | undefined} eventAt 按 seq 读取会话事件
 * @returns {boolean[]} 长度为 nodes.length + 1 的切点平衡表
 * @throws {Error} surface 中出现了没有配对调用的 tool/result（surface 已损坏）
 */
export function computeCutBalance(nodes, eventAt) {
  /** @type {boolean[]} */
  const cuts = [true]
  let inProgress = 0
  for (const seq of nodes) {
    const event = eventAt(seq)
    let delta = 0
    if (event !== undefined && event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (Array.isArray(content)) {
        for (const block of content) if (block?.type === 'tool-call') delta += 1
      }
    } else if (event !== undefined && event.type === 'tool/result') {
      delta = -1
    }
    inProgress += delta
    if (inProgress < 0) {
      throw new Error(`surface 在 seq ${seq} 处出现没有配对调用的 tool/result，surface 可能已损坏`)
    }
    cuts.push(inProgress === 0)
  }
  return cuts
}

/**
 * 选出要截断的 surface 区间。
 *
 * 规则：
 * - 起点：给了 `floorIndex` 就从它的下一个节点开始（上限之前的节点永不被覆盖）；
 *   没给则跳过开头的 `system/message`，与旧行为一致
 * - 终点由 `uptoSeq` 决定；省略时取 surface 尾节点（即「截断全部」）
 * - 终点若不在平衡切点上，向前回退到最近的平衡切点
 * - 起点若不在平衡切点上，向后推进到最近的平衡切点
 * - 回退/推进后若区间为空或端点仍不平衡，返回 null（宁可不截，也不截坏）
 * @param {{ nodes: readonly number[], eventAt: (seq: number) => ({ type?: string, data?: any } | undefined), uptoSeq?: number, floorIndex?: number }} input
 * @returns {{ start: number, end: number, startIdx: number, endIdx: number, shadowedSeqs: number[] } | null}
 */
export function selectTruncateRange(input) {
  const { nodes, eventAt, uptoSeq, floorIndex } = input
  if (!Array.isArray(nodes) || nodes.length === 0) return null

  const cuts = computeCutBalance(nodes, eventAt)

  let startIdx
  if (floorIndex === undefined) {
    // 旧行为：跳过开头的系统提示词，它们永远不进截断区间。
    startIdx = 0
    while (startIdx < nodes.length) {
      const event = eventAt(nodes[startIdx])
      if (event === undefined || event.type !== SYSTEM_TYPE) break
      startIdx += 1
    }
  } else {
    // 上限之前的节点是「保留下来的头部」，截断从它之后开始。
    if (!Number.isSafeInteger(floorIndex) || floorIndex < 0) return null
    startIdx = floorIndex + 1
  }
  if (startIdx >= nodes.length) return null

  let endIdx
  if (uptoSeq === undefined) {
    endIdx = nodes.length - 1
  } else {
    endIdx = nodes.indexOf(uptoSeq)
    if (endIdx === -1) return null
  }
  if (endIdx < startIdx) return null

  while (endIdx > startIdx && cuts[endIdx + 1] !== true) endIdx -= 1
  if (cuts[endIdx + 1] !== true) return null

  while (startIdx < endIdx && cuts[startIdx] !== true) startIdx += 1
  if (cuts[startIdx] !== true) return null

  return {
    start: nodes[startIdx],
    end: nodes[endIdx],
    startIdx,
    endIdx,
    shadowedSeqs: nodes.slice(startIdx, endIdx + 1),
  }
}

/** 用法说明文案，命令与工具共用一处。 */
export const EXCERPT_USAGE = '用法：/excerpt（按已保存的上限截断）、'
  + '/excerpt --upto <seq>（截断到指定位置）、'
  + '/excerpt --anchor <seq>|none（设/清截断上限）、'
  + '/excerpt --keep-prompt on|off（是否合并用户提示词）。'

/**
 * 解析 `/excerpt` 的参数。
 *
 * 逐 token 顺序消费：带值的参数在消费掉自己的取值后跳过该 token，
 * 因此不会把同一个取值解析两次，也不会误把取值当成位置参数。
 * @param {unknown} rawInput 命令名之后的原始输入
 * @returns {{ floor?: object, uptoSeq?: number, anchor?: number | null, keepPrompt?: boolean } | { error: string }}
 */
export function parseExcerptArgs(rawInput) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (text === '') return { floor: undefined, uptoSeq: undefined, anchor: undefined, keepPrompt: undefined }

  const tokens = text.split(/\s+/u)
  let floor
  let uptoSeq
  let anchor
  let keepPrompt
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    const inline = /^--([a-z-]+)=(.+)$/u.exec(token)
    const name = inline === null ? token : `--${inline[1]}`
    const value = inline === null ? tokens[i + 1] : inline[2]
    const consume = () => { if (inline === null) i += 1 }

    if (name === '--anchor') {
      if (value === undefined) return { error: EXCERPT_USAGE }
      if (value === 'none') { anchor = null; consume(); continue }
      if (!/^\d+$/u.test(value)) return { error: EXCERPT_USAGE }
      const seq = Number(value)
      if (!Number.isSafeInteger(seq)) return { error: EXCERPT_USAGE }
      anchor = seq
      consume()
      continue
    }
    if (name === '--keep-prompt') {
      if (value === 'on') keepPrompt = true
      else if (value === 'off') keepPrompt = false
      else return { error: EXCERPT_USAGE }
      consume()
      continue
    }
    if (name === '--floor') {
      if (value === undefined) return { error: EXCERPT_USAGE }
      const parsed = parseFloorArg(value)
      if ('error' in parsed) return { error: parsed.error }
      floor = parsed.floor
      consume()
      continue
    }
    if (name === '--upto') {
      if (value === undefined || !/^\d+$/u.test(value)) return { error: EXCERPT_USAGE }
      const parsed = Number(value)
      if (!Number.isSafeInteger(parsed)) return { error: EXCERPT_USAGE }
      uptoSeq = parsed
      consume()
      continue
    }
    if (/^\d+$/u.test(token)) {
      const parsed = Number(token)
      if (!Number.isSafeInteger(parsed)) return { error: EXCERPT_USAGE }
      uptoSeq = parsed
      continue
    }
    return { error: EXCERPT_USAGE }
  }
  return { floor, uptoSeq, anchor, keepPrompt }
}