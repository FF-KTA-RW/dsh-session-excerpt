import assert from 'node:assert/strict'
import {
  DEFAULT_FLOOR,
  anchorIndexOf,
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
  assert.deepEqual(normalizeFloor({ kind: 'system' }), { keepPrompt: false, at: undefined, turn: undefined })
  assert.deepEqual(normalizeFloor({ kind: 'prompt' }), { keepPrompt: true, at: undefined, turn: undefined })
  assert.deepEqual(normalizeFloor({ kind: 'at', seq: 42 }), { keepPrompt: true, at: 42, turn: undefined })
  assert.equal(normalizeFloor({ kind: 'at', seq: -1 }), undefined)
  assert.equal(normalizeFloor({ kind: 'at', seq: 1.5 }), undefined)
  assert.equal(normalizeFloor({ kind: 'at' }), undefined)
  assert.equal(normalizeFloor({ kind: 'nope' }), undefined)
  assert.equal(normalizeFloor(null), undefined)
  assert.equal(normalizeFloor('system'), undefined)
}

// ── 取值解析 ─────────────────────────────────────────────────────────
{
  assert.deepEqual(parseFloorArg('system'), { floor: { keepPrompt: false, at: undefined } })
  assert.deepEqual(parseFloorArg('prompt'), { floor: { keepPrompt: true, at: undefined } })
  assert.deepEqual(parseFloorArg('at:7'), { floor: { keepPrompt: true, at: 7 } })
  assert.deepEqual(parseFloorArg('at:0'), { floor: { keepPrompt: true, at: 0 } })
  assert.ok('error' in parseFloorArg('at:'))
  assert.ok('error' in parseFloorArg('at:-2'))
  assert.ok('error' in parseFloorArg('at:2.5'))
  assert.ok('error' in parseFloorArg('SYSTEM'))
  assert.ok('error' in parseFloorArg(''))
}

// ── 描述文本稳定 ─────────────────────────────────────────────────────
{
  assert.equal(describeFloor({ keepPrompt: false }), 'off')
  assert.equal(describeFloor({ keepPrompt: true }), 'prompt')
  assert.equal(describeFloor({ keepPrompt: true, at: 9 }), 'at:9')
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
  assert.deepEqual(latestFloor(events, readRecord), { keepPrompt: true, at: 2, turn: undefined })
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
  const seq = writeFloorRecord(session, { keepPrompt: true, at: undefined }, api)
  assert.equal(seq, 11)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].type, FLOOR_RECORD_TYPE)
  assert.deepEqual(calls[0].data, { keepPrompt: true })

  // 真实故障：记录里带 undefined，宿主以 non-JSON-serializable 拒绝整条写入。
  {
    const captured = []
    const recording = { appendPluginRecord: (_session, _type, data) => { captured.push(data); return 1 } }
    writeFloorRecord(session, { keepPrompt: true, at: 12, turn: undefined }, recording)
    writeFloorRecord(session, { keepPrompt: false, at: undefined, turn: undefined }, recording)
    assert.deepEqual(captured[0], { keepPrompt: true, at: 12 }, '不得写入 undefined 字段')
    assert.deepEqual(captured[1], { keepPrompt: false })
    for (const payload of captured) {
      assert.equal(JSON.stringify(payload).includes('undefined'), false, '载荷必须可被 JSON 无损表达')
      assert.equal(Object.values(payload).some(value => value === undefined), false)
    }
  }
  assert.throws(
    () => writeFloorRecord(session, { keepPrompt: false }, undefined),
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
    resolveFloorIndex({ floor: { keepPrompt: false }, nodes, eventAt }),
    { index: 0 },
  )
  assert.deepEqual(
    resolveFloorIndex({ floor: { keepPrompt: true }, nodes, eventAt }),
    { index: 1, span: { first: 1, last: 3 } },
    '用户提示词档位以基线位置为准，后续副本由合并消除',
  )
  assert.deepEqual(
    resolveFloorIndex({ floor: { at: 40 }, nodes, eventAt }),
    { index: 3 },
  )
  assert.ok('error' in resolveFloorIndex({ floor: { at: 99 }, nodes, eventAt }))
  assert.ok('error' in resolveFloorIndex({ floor: { keepPrompt: false }, nodes: [], eventAt }))

  // 没有用户提示词时该档位必须明确报错，而不是悄悄退回系统提示词
  const noInstructions = [10, 20]
  const plainAt = seq => ({
    type: seq === 10 ? 'system/message' : 'user/message',
    data: { source: { kind: 'user' } },
  })
  // 没有工作区指令时保护是空操作，退回系统提示词（否则默认截断会失败）
  assert.deepEqual(resolveFloorIndex({ floor: { keepPrompt: true }, nodes: noInstructions, eventAt: plainAt }), { index: 0 })

  // 多个 system/message：可能是普通动态段增量（如 tools:sdk 更新），不再拒绝；
  // 截断写入的 compaction/summary 会触发宿主在下一次请求前重建系统提示词。
  const twoSystems = [10, 20, 30]
  const twoAt = seq => ({
    type: seq === 30 ? 'user/message' : 'system/message',
    data: { source: { kind: 'system-prompt' } },
  })
  assert.deepEqual(
    resolveFloorIndex({ floor: { keepPrompt: false }, nodes: twoSystems, eventAt: twoAt }),
    { index: 0 },
    '多个 system 节点时仍以首个 system 为截断起点',
  )
  assert.deepEqual(
    resolveFloorIndex({ floor: { keepPrompt: true }, nodes: twoSystems, eventAt: twoAt }),
    { index: 0 },
    '没有工作区指令时退回首个 system，不因后面的追加 system 拒绝',
  )
  assert.deepEqual(
    resolveFloorIndex({ floor: { at: 30 }, nodes: twoSystems, eventAt: twoAt }),
    { index: 2 },
    '锚点在普通消息上时允许跨过后续追加的 system 节点截断',
  )
  assert.ok(
    'error' in resolveFloorIndex({ floor: { at: 20 }, nodes: twoSystems, eventAt: twoAt }),
    '锚点仍不能直接指向 system 节点',
  )
}

// ── 记录升级：旧形状读成新形状 ───────────────────────────────────────
{
  assert.deepEqual(normalizeFloor({ kind: 'system' }), { keepPrompt: false, at: undefined, turn: undefined })
  assert.deepEqual(normalizeFloor({ kind: 'prompt' }), { keepPrompt: true, at: undefined, turn: undefined })
  assert.deepEqual(normalizeFloor({ kind: 'at', seq: 21 }), { keepPrompt: true, at: 21, turn: undefined })
  // 新形状
  assert.deepEqual(normalizeFloor({ keepPrompt: false }), { keepPrompt: false, at: undefined, turn: undefined })
  assert.deepEqual(normalizeFloor({ keepPrompt: true, at: 49, turn: 3 }), { keepPrompt: true, at: 49, turn: 3 })
  assert.deepEqual(normalizeFloor({ keepPrompt: true, at: undefined }), { keepPrompt: true, at: undefined, turn: undefined })
  // 非法
  assert.equal(normalizeFloor({ at: -1 }), undefined)
  assert.equal(normalizeFloor({ keepPrompt: 'yes' }), undefined)
  assert.equal(normalizeFloor(null), undefined)
}

// ── 描述文本 ─────────────────────────────────────────────────────────
{
  assert.equal(describeFloor({ keepPrompt: true }), 'prompt')
  assert.equal(describeFloor({ keepPrompt: false }), 'off')
  assert.equal(describeFloor({ keepPrompt: true, at: 21, turn: 2 }), 'at:21 (第 2 轮)')
  assert.equal(describeFloor({ keepPrompt: false, at: 21 }), 'at:21')
}

// ── 锚点解析：设置期校验 ─────────────────────────────────────────────
{
  const nodes = [10, 20, 30, 40]
  const eventAt = seq => ({ type: seq === 10 ? 'system/message' : 'user/message', data: { source: { kind: 'user' } } })
  assert.deepEqual(anchorIndexOf({ floor: { at: 30 }, nodes, eventAt }), { index: 2 })
  assert.deepEqual(anchorIndexOf({ floor: {}, nodes, eventAt }), { index: undefined })
  const missing = anchorIndexOf({ floor: { at: 99 }, nodes, eventAt })
  assert.ok('error' in missing && missing.error.includes('不在'), `实际：${JSON.stringify(missing)}`)
  const onSystem = anchorIndexOf({ floor: { at: 10 }, nodes, eventAt })
  assert.ok('error' in onSystem && onSystem.error.includes('系统提示词'), `实际：${JSON.stringify(onSystem)}`)
}

console.log('floor.test.mjs: OK')
