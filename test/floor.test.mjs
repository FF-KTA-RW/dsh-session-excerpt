import assert from 'node:assert/strict'
import {
  DEFAULT_FLOOR,
  FLOOR_RECORD_TYPE,
  describeFloor,
  findInstructionSpan,
  latestFloor,
  normalizeFloor,
  parseFloorArg,
  resolveFloorIndex,
  writeFloorRecord,
} from '../floor.js'

// ── 载荷归一化 ───────────────────────────────────────────────────────
{
  assert.deepEqual(normalizeFloor({ kind: 'system' }), { kind: 'system' })
  assert.deepEqual(normalizeFloor({ kind: 'prompt' }), { kind: 'prompt' })
  assert.deepEqual(normalizeFloor({ kind: 'at', seq: 42 }), { kind: 'at', seq: 42 })
  assert.equal(normalizeFloor({ kind: 'at', seq: -1 }), undefined)
  assert.equal(normalizeFloor({ kind: 'at', seq: 1.5 }), undefined)
  assert.equal(normalizeFloor({ kind: 'at' }), undefined)
  assert.equal(normalizeFloor({ kind: 'nope' }), undefined)
  assert.equal(normalizeFloor(null), undefined)
  assert.equal(normalizeFloor('system'), undefined)
}

// ── 取值解析 ─────────────────────────────────────────────────────────
{
  assert.deepEqual(parseFloorArg('system'), { floor: { kind: 'system' } })
  assert.deepEqual(parseFloorArg('prompt'), { floor: { kind: 'prompt' } })
  assert.deepEqual(parseFloorArg('at:7'), { floor: { kind: 'at', seq: 7 } })
  assert.deepEqual(parseFloorArg('at:0'), { floor: { kind: 'at', seq: 0 } })
  assert.ok('error' in parseFloorArg('at:'))
  assert.ok('error' in parseFloorArg('at:-2'))
  assert.ok('error' in parseFloorArg('at:2.5'))
  assert.ok('error' in parseFloorArg('SYSTEM'))
  assert.ok('error' in parseFloorArg(''))
}

// ── 描述文本稳定 ─────────────────────────────────────────────────────
{
  assert.equal(describeFloor({ kind: 'system' }), 'system')
  assert.equal(describeFloor({ kind: 'prompt' }), 'prompt')
  assert.equal(describeFloor({ kind: 'at', seq: 9 }), 'at:9')
}

// ── 日志读取：后写覆盖先写，非法记录被跳过 ───────────────────────────
{
  const record = (seq, data) => ({ type: FLOOR_RECORD_TYPE, seq, data })
  const events = [
    { seq: 0, type: 'turn/start' },
    record(1, { kind: 'prompt' }),
    { seq: 2, type: 'user/message' },
    record(3, { kind: 'at', seq: 2 }),
    record(4, { kind: 'broken' }),
  ]
  const readRecord = event => (event !== undefined && event.type === FLOOR_RECORD_TYPE)
    ? { type: event.type, seq: event.seq, data: event.data }
    : undefined
  assert.deepEqual(latestFloor(events, readRecord), { kind: 'at', seq: 2 })
  assert.deepEqual(latestFloor([], readRecord), { ...DEFAULT_FLOOR })
  // 只有非法记录时退回默认，而不是报错
  const onlyBroken = [record(1, { kind: 'broken' })]
  assert.deepEqual(latestFloor(onlyBroken, readRecord), { ...DEFAULT_FLOOR })
  // 非本插件记录不参与
  const otherPlugin = [{ seq: 0, type: 'plugin:other/thing', data: { kind: 'prompt' } }]
  assert.deepEqual(latestFloor(otherPlugin, readRecord), { ...DEFAULT_FLOOR })
}

// ── 写入：调用注入的 API，异常向上抛 ─────────────────────────────────
{
  const calls = []
  const api = { appendPluginRecord: (session, type, data) => { calls.push({ session, type, data }); return 11 } }
  const session = { id: 's1' }
  const seq = writeFloorRecord(session, { kind: 'prompt' }, api)
  assert.equal(seq, 11)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].type, FLOOR_RECORD_TYPE)
  assert.deepEqual(calls[0].data, { kind: 'prompt' })

  assert.throws(
    () => writeFloorRecord(session, { kind: 'system' }, undefined),
    /无法持久化/,
    '缺少宿主 API 时必须显式报错，不能静默成功',
  )
}

// ── surface 解析：系统提示词 / 用户提示词 / 指定消息 ─────────────────
{
  const kinds = [
    'system/message',
    'user/message',
    'assistant/message',
    'user/message',
    'assistant/message',
  ]
  const sources = [undefined, 'agent-instructions', undefined, 'agent-instructions', undefined]
  const nodes = [10, 20, 30, 40, 50]
  const eventAt = seq => {
    const i = nodes.indexOf(seq)
    if (i === -1) return undefined
    const type = kinds[i]
    const source = sources[i] === undefined ? undefined : { kind: sources[i] }
    return { type, data: { source, content: [] } }
  }

  assert.deepEqual(findInstructionSpan(nodes, eventAt), { first: 1, last: 3 })

  assert.deepEqual(
    resolveFloorIndex({ floor: { kind: 'system' }, nodes, eventAt }),
    { index: 0 },
  )
  assert.deepEqual(
    resolveFloorIndex({ floor: { kind: 'prompt' }, nodes, eventAt }),
    { index: 1, span: { first: 1, last: 3 } },
    '用户提示词档位以基线位置为准，后续副本由合并消除',
  )
  assert.deepEqual(
    resolveFloorIndex({ floor: { kind: 'at', seq: 40 }, nodes, eventAt }),
    { index: 3 },
  )
  assert.ok('error' in resolveFloorIndex({ floor: { kind: 'at', seq: 99 }, nodes, eventAt }))
  assert.ok('error' in resolveFloorIndex({ floor: { kind: 'system' }, nodes: [], eventAt }))

  // 没有用户提示词时该档位必须明确报错，而不是悄悄退回系统提示词
  const noInstructions = [10, 20]
  const plainAt = seq => ({
    type: seq === 10 ? 'system/message' : 'user/message',
    data: { source: { kind: 'user' } },
  })
  assert.ok('error' in resolveFloorIndex({ floor: { kind: 'prompt' }, nodes: noInstructions, eventAt: plainAt }))

  // in-history：多于一个 system 节点时拒绝，避免留下过期提示词
  const twoSystems = [10, 20, 30]
  const twoAt = seq => ({
    type: seq === 30 ? 'user/message' : 'system/message',
    data: { source: { kind: 'system-prompt' } },
  })
  const refusal = resolveFloorIndex({ floor: { kind: 'system' }, nodes: twoSystems, eventAt: twoAt })
  assert.ok('error' in refusal)
  assert.ok(refusal.error.includes('系统提示词'), '拒绝原因必须点名系统提示词')
}

console.log('floor.test.mjs: OK')
