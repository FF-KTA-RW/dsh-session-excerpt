import assert from 'node:assert/strict'
import {
  computeCutBalance,
  parseExcerptArgs,
  selectTruncateRange,
} from '../range.js'

/** 造一个最小事件读取器：seq -> 事件。 */
function reader(events) {
  return seq => events.get(seq)
}

/** 一条 assistant 消息，带 n 个 tool-call 块。 */
function assistant(seq, toolCalls = 0) {
  const content = []
  for (let i = 0; i < toolCalls; i += 1) content.push({ type: 'tool-call', callId: `c${seq}-${i}`, name: 'x', argsRaw: '{}' })
  if (toolCalls === 0) content.push({ type: 'text', text: 'ok' })
  return [seq, { type: 'assistant/message', data: { message: { content } } }]
}

function toolResult(seq) {
  return [seq, { type: 'tool/result', data: { message: { content: [] } } }]
}

function user(seq) {
  return [seq, { type: 'user/message', data: { content: [] } }]
}

function system(seq) {
  return [seq, { type: 'system/message', data: { message: { content: [] } } }]
}

// ── computeCutBalance ────────────────────────────────────────────────
{
  const events = new Map([system(0), user(1), assistant(2, 1), toolResult(3), assistant(4)])
  const cuts = computeCutBalance([0, 1, 2, 3, 4], reader(events))
  assert.equal(cuts.length, 6, '切点数应为节点数 + 1')
  assert.deepEqual(cuts, [true, true, true, false, true, true], '工具调用跨越的切点必须不平衡')
}

{
  // 没有工具调用时所有切点平衡
  const events = new Map([system(0), user(1), assistant(2)])
  assert.deepEqual(computeCutBalance([0, 1, 2], reader(events)), [true, true, true, true])
}

{
  // 没有配对调用的 tool/result 视为 surface 损坏
  const events = new Map([system(0), user(1), toolResult(2)])
  assert.throws(() => computeCutBalance([0, 1, 2], reader(events)), /surface 可能已损坏/u)
}

// ── selectTruncateRange：基础 ────────────────────────────────────────
{
  const events = new Map([system(0), user(1), assistant(2), user(3), assistant(4)])
  const range = selectTruncateRange({ nodes: [0, 1, 2, 3, 4], eventAt: reader(events) })
  assert.notEqual(range, null)
  assert.equal(range.start, 1, '起点必须是第一个非 system 节点')
  assert.equal(range.end, 4, '省略 uptoSeq 时截断到 surface 尾')
  assert.deepEqual(range.shadowedSeqs, [1, 2, 3, 4], 'system prompt 永不被覆盖')
}

{
  // uptoSeq 指定终点
  const events = new Map([system(0), user(1), assistant(2), user(3), assistant(4)])
  const range = selectTruncateRange({ nodes: [0, 1, 2, 3, 4], eventAt: reader(events), uptoSeq: 2 })
  assert.notEqual(range, null)
  assert.equal(range.start, 1)
  assert.equal(range.end, 2)
  assert.deepEqual(range.shadowedSeqs, [1, 2])
}

// ── selectTruncateRange：不可截断的情形 ──────────────────────────────
{
  // 只有 system prompt
  const events = new Map([system(0)])
  assert.equal(selectTruncateRange({ nodes: [0], eventAt: reader(events) }), null)
}

{
  // uptoSeq 落在 system prompt 上（区间为空）
  const events = new Map([system(0), user(1)])
  assert.equal(selectTruncateRange({ nodes: [0, 1], eventAt: reader(events), uptoSeq: 0 }), null)
}

{
  // uptoSeq 不在 surface 上
  const events = new Map([system(0), user(1)])
  assert.equal(selectTruncateRange({ nodes: [0, 1], eventAt: reader(events), uptoSeq: 99 }), null)
}

{
  // 空 surface
  assert.equal(selectTruncateRange({ nodes: [], eventAt: () => undefined }), null)
}

// ── selectTruncateRange：平衡回退 ────────────────────────────────────
{
  // 尾节点是一个带未完成工具调用的 assistant：终点必须回退到平衡切点
  const events = new Map([system(0), user(1), assistant(2), assistant(3, 1)])
  const range = selectTruncateRange({ nodes: [0, 1, 2, 3], eventAt: reader(events) })
  assert.notEqual(range, null)
  assert.equal(range.end, 2, '终点回退到工具调用之前的平衡切点')
  assert.deepEqual(range.shadowedSeqs, [1, 2])
}

{
  // 起点之前的切点由构造保证平衡：只有 system 节点头在其前，它们不改变进行中计数。
  // surface: system(0), assistant(1)带1个工具调用, tool/result(2), assistant(3)
  // 切点:   cuts[0]=T cuts[1]=T cuts[2]=F cuts[3]=T cuts[4]=T
  const events = new Map([system(0), assistant(1, 1), toolResult(2), assistant(3)])
  const range = selectTruncateRange({ nodes: [0, 1, 2, 3], eventAt: reader(events) })
  assert.notEqual(range, null)
  assert.equal(range.start, 1, '起点是第一个非 system 节点')
  assert.equal(range.end, 3, '尾部切点平衡，不回退')
  assert.deepEqual(range.shadowedSeqs, [1, 2, 3], '区间整体覆盖一次完整工具调用')
}

{
  // 终点回退后与起点重合且该点不平衡：拒绝截断
  // surface: assistant(0)带1个工具调用（无 system 头）
  const events = new Map([assistant(0, 1)])
  assert.equal(selectTruncateRange({ nodes: [0], eventAt: reader(events) }), null)
}

// ── parseExcerptArgs ──────────────────────────────────────────────────
{
  const empty = { floor: undefined, uptoSeq: undefined, anchor: undefined, keepPrompt: undefined }
  assert.deepEqual(parseExcerptArgs(''), empty)
  assert.deepEqual(parseExcerptArgs('   '), empty)
  assert.deepEqual(parseExcerptArgs('--upto 12'), { floor: undefined, uptoSeq: 12, anchor: undefined, keepPrompt: undefined })
  assert.deepEqual(parseExcerptArgs('  --upto   7  '), { floor: undefined, uptoSeq: 7, anchor: undefined, keepPrompt: undefined })
  assert.deepEqual(parseExcerptArgs('--upto 0'), { floor: undefined, uptoSeq: 0, anchor: undefined, keepPrompt: undefined })
  assert.ok('error' in parseExcerptArgs('--upto'))
  assert.ok('error' in parseExcerptArgs('--upto abc'))
  assert.ok('error' in parseExcerptArgs('--upto -1'))
  assert.ok('error' in parseExcerptArgs('garbage'))
  assert.deepEqual(parseExcerptArgs(undefined), empty, '非字符串输入按无参数处理，即截断全部')
}

// ── 参数解析：--floor 与 --upto 可组合 ───────────────────────────────
{
  const base = { floor: undefined, anchor: undefined, keepPrompt: undefined }
  assert.deepEqual(parseExcerptArgs('--floor prompt'), { ...base, floor: { keepPrompt: true, at: undefined }, uptoSeq: undefined })
  assert.deepEqual(parseExcerptArgs('--floor at:12'), { ...base, floor: { keepPrompt: true, at: 12 }, uptoSeq: undefined })
  assert.deepEqual(
    parseExcerptArgs('--floor system --upto 9'),
    { ...base, floor: { keepPrompt: false, at: undefined }, uptoSeq: 9 },
  )
  // 顺序无关，取值不会被二次解析
  assert.deepEqual(
    parseExcerptArgs('--upto 9 --floor prompt'),
    { ...base, floor: { keepPrompt: true, at: undefined }, uptoSeq: 9 },
  )
  // 等号写法同样支持
  assert.deepEqual(parseExcerptArgs('--floor=prompt'), { ...base, floor: { keepPrompt: true, at: undefined }, uptoSeq: undefined })
  assert.deepEqual(parseExcerptArgs('--upto=4'), { ...base, uptoSeq: 4 })
  // 位置参数等价于 --upto
  assert.deepEqual(parseExcerptArgs('12'), { ...base, uptoSeq: 12 })

  assert.ok('error' in parseExcerptArgs('--floor bogus'))
  assert.ok('error' in parseExcerptArgs('--floor'))
  assert.ok('error' in parseExcerptArgs('--floor prompt --upto'))
}

// ── 参数解析：新语法 --anchor / --keep-prompt ────────────────────────
{
  const base = { floor: undefined, uptoSeq: undefined }
  assert.deepEqual(parseExcerptArgs('--anchor 42'), { ...base, anchor: 42, keepPrompt: undefined })
  assert.deepEqual(parseExcerptArgs('--anchor none'), { ...base, anchor: null, keepPrompt: undefined })
  assert.deepEqual(parseExcerptArgs('--anchor=7'), { ...base, anchor: 7, keepPrompt: undefined })
  assert.deepEqual(parseExcerptArgs('--keep-prompt on'), { ...base, anchor: undefined, keepPrompt: true })
  assert.deepEqual(parseExcerptArgs('--keep-prompt off'), { ...base, anchor: undefined, keepPrompt: false })
  assert.deepEqual(
    parseExcerptArgs('--anchor 42 --keep-prompt off'),
    { ...base, anchor: 42, keepPrompt: false },
  )
  assert.deepEqual(
    parseExcerptArgs('--anchor 42 --upto 50'),
    { ...base, anchor: 42, keepPrompt: undefined, uptoSeq: 50 },
  )
  assert.ok('error' in parseExcerptArgs('--anchor'))
  assert.ok('error' in parseExcerptArgs('--anchor abc'))
  assert.ok('error' in parseExcerptArgs('--keep-prompt'))
  assert.ok('error' in parseExcerptArgs('--keep-prompt maybe'))
}

// ── 自定义起点：floorIndex 之后才是可截断区间 ───────────────────────
{
  const nodes = [100, 101, 102, 103, 104]
  const eventAt = seq => ({
    type: seq === 100 ? 'system/message' : (seq === 104 ? 'assistant/message' : 'user/message'),
    data: { source: { kind: seq === 102 ? 'agent-instructions' : 'user' }, content: [] },
  })

  // floorIndex = 2 → 从下标 3 开始
  const withFloor = selectTruncateRange({ nodes, eventAt, floorIndex: 2 })
  assert.equal(withFloor.startIdx, 3)
  assert.equal(withFloor.endIdx, 4)
  assert.deepEqual(withFloor.shadowedSeqs, [103, 104])

  // 不传 floorIndex 保持旧行为：跳过 system，从下标 1 开始
  const legacy = selectTruncateRange({ nodes, eventAt })
  assert.equal(legacy.startIdx, 1)

  // floorIndex 落在末尾之后 → 没有可截断内容
  assert.equal(selectTruncateRange({ nodes, eventAt, floorIndex: 4 }), null)

  // floorIndex 越界 → 返回 null，不静默改区间
  assert.equal(selectTruncateRange({ nodes, eventAt, floorIndex: -1 }), null)
  assert.equal(selectTruncateRange({ nodes, eventAt, floorIndex: 9 }), null)
}

console.log('range.test.mjs: OK')