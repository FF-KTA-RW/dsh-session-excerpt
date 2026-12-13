import assert from 'node:assert/strict'
import {
  DEFAULT_FLOOR,
  FLOOR_RECORD_TYPE,
  describeFloor,
  latestFloor,
  normalizeFloor,
  parseFloorArg,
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

console.log('floor.test.mjs: OK')
