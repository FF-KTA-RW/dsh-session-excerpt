import assert from 'node:assert/strict'
import { apply, Config, inject, name, resolveDescriptionLanguage } from '../index.js'
import { TRUNCATE_SUMMARY_PREFIX } from '../marker.js'
import { formatCheckpointTime } from '../truncate.js'

const ZH_DESCRIPTION = '在不删除会话历史记录的情况下，截断较旧的对话上下文'
const EN_DESCRIPTION = 'Truncate older conversation context without deleting session history'

/**
 * 造一个能承接 /excerpt 的假会话：surface 按 surfaceOp 折叠（与宿主同语义），append 真实落日志。
 *
 * 同时模拟宿主的 replace 契约：替换型事件必须用 `sourceEventSeqs` 申报**每一个**
 * 被覆盖的节点，漏一个就拒绝。真实宿主正是这样拒绝合并写回的——夹具不模拟它，
 * 这类违约就只能在浏览器里暴露。
 * @param {object[]} seed 预置事件
 */
function fakeAgentSession(seed) {
  const log = seed.map((event, seq) => ({ seq, time: Date.now(), ...event }))
  const SURFACE_TYPES = ['system/message', 'user/message', 'assistant/message', 'tool/result']
  const nodes = []
  for (const event of log) {
    if (!SURFACE_TYPES.includes(event.type)) continue
    applySurface(event)
  }

  /** 按宿主语义把一条 surface 事件并入 nodes；替换必须完整申报被覆盖节点。 */
  function applySurface(event) {
    const op = event.surfaceOp
    if (op === undefined || op === 'append') {
      nodes.push(event.seq)
      return
    }
    const startIdx = nodes.indexOf(op.startSeq)
    const endIdx = nodes.indexOf(op.endSeq)
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
      throw new Error(`surface replace: ${op.startSeq}..${op.endSeq} 不在当前 surface 上`)
    }
    const shadowed = nodes.slice(startIdx, endIdx + 1)
    const cited = new Set(event.sourceEventSeqs ?? [])
    const missing = shadowed.filter(seq => !cited.has(seq))
    if (missing.length > 0) {
      throw new Error(`surface replace: sourceEventSeqs must include every shadowed surface node; missing ${missing.join(',')}`)
    }
    nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
  }

  return {
    log,
    get seq() { return log.length },
    get surface() { return { nodes: [...nodes] } },
    eventAt(seq) { return log[seq] },
    deriveEventMessage(event) {
      if (event.type === 'user/message' || event.type === 'assistant/message') return event.data.message
      return null
    },
    append(type, data, opts) {
      const event = { type, seq: log.length, time: Date.now(), data, ...opts === undefined ? {} : opts }
      if (SURFACE_TYPES.includes(type)) applySurface(event)
      log.push(event)
      return event
    },
  }
}

/** 造一个最小的 ctx：记录注册内容。 */
function fakeCtx() {
  const commands = []
  const tools = []
  return {
    commands,
    tools,
    ctx: {
      commands: { register: definition => { commands.push(definition); return () => {} } },
      get: key => (key === 'tools'
        ? { register: definition => { tools.push(definition); return () => {} } }
        : undefined),
    },
  }
}

/** 一个已有一轮对话的会话（种子事件必须带 surfaceOp: 'append'，否则不算对话）。 */
function seededSession() {
  return fakeAgentSession([
    { type: 'system/message', surfaceOp: 'append', data: { message: { role: 'system', content: [{ type: 'text', text: 'system' }] } } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: { message: { role: 'user', content: [{ type: 'text', text: '你好' }] } } },
    { type: 'assistant/message', surfaceOp: 'append', data: { message: { role: 'assistant', content: [{ type: 'text', text: '你好呀' }] } } },
    { type: 'turn/end', data: { turn: 1 } },
  ])
}

// ── 注册面 ───────────────────────────────────────────────────────────
{
  assert.equal(name, 'session-excerpt')
  assert.deepEqual(inject, ['commands'], '只硬依赖命令注册表')
  assert.ok(Config === undefined || typeof Config === 'object', 'Config 只能省略或是 schema 对象')

  const { ctx, commands, tools } = fakeCtx()
  apply(ctx, {})

  assert.equal(commands.length, 2, '应注册 excerpt 与 carry 两个命令')
  assert.equal(commands[0].name, 'excerpt', '第一个命令名必须是 excerpt')
  assert.ok(typeof commands[0].description === 'string' && commands[0].description.length > 0)
  const carryCommand = commands.find(command => command.name === 'carry')
  assert.ok(carryCommand !== undefined, '必须注册 carry 命令')
  assert.equal(carryCommand.definitionId, 'dsh-session-excerpt/carry')
  assert.ok(typeof carryCommand.description === 'string' && carryCommand.description.length > 0)
  assert.equal(typeof carryCommand.handler, 'function')
  assert.ok(carryCommand.input !== undefined && typeof carryCommand.input.hint === 'string', 'carry 必须声明 input.hint，输入框才会把带参数的 /carry 当命令')
  assert.ok(carryCommand.input.hint.includes('--to <seq>'))

  assert.equal(tools.length, 1, '应注册一个找回工具')
  assert.equal(tools[0].name, 'session_excerpt_recall')
  assert.equal(typeof tools[0].output.render, 'function')
  assert.equal(tools[0].output.schema.type, 'string')
  assert.equal(tools[0].parameters.type, 'object')

  // 新能力必须在 schema 里对模型可见
  const props = tools[0].parameters.properties
  for (const key of ['query', 'from', 'to', 'scope', 'cursor', 'before', 'after', 'offset', 'limit']) {
    assert.ok(props[key] !== undefined, `工具参数缺少 ${key}`)
  }
  assert.deepEqual(props.scope.enum, ['truncated', 'all'])

  // 工具说明要告诉模型可以批量调用
  assert.ok(
    tools[0].description.includes('several times in the same turn'),
    '工具说明应提示可以在一轮内多次调用',
  )
}

// ── 指令描述语言 ─────────────────────────────────────────────────────
{
  assert.equal(resolveDescriptionLanguage({ descriptionLanguage: 'zh' }), 'zh')
  assert.equal(resolveDescriptionLanguage({ descriptionLanguage: 'en' }), 'en')

  // auto 依据宿主进程的区域设置，按同一规则推导期望值
  let expected = 'en'
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale
    if (typeof locale === 'string' && locale.toLowerCase().startsWith('zh')) expected = 'zh'
  } catch {
    expected = 'en'
  }
  assert.equal(resolveDescriptionLanguage({}), expected, 'auto 应跟随宿主区域设置')
  assert.equal(resolveDescriptionLanguage(undefined), expected)

  const zhCtx = fakeCtx()
  apply(zhCtx.ctx, { descriptionLanguage: 'zh' })
  assert.equal(zhCtx.commands[0].description, ZH_DESCRIPTION, '显式 zh 时必须用中文描述')

  const enCtx = fakeCtx()
  apply(enCtx.ctx, { descriptionLanguage: 'en' })
  assert.equal(enCtx.commands[0].description, EN_DESCRIPTION, '显式 en 时必须用英文描述')
}

// ── /excerpt 正常路径 ─────────────────────────────────────────────────
{
  const { ctx, commands } = fakeCtx()
  apply(ctx, {})
  const session = seededSession()
  const before = session.seq

  const result = await commands[0].handler({
    agent: { session },
    rawInput: '',
    commandId: 'cmd-1',
  })

  assert.equal(result.kind, 'success', `期望成功，实际：${result.text}`)
  assert.ok(result.text.includes('条内容'), '结果应报告被截断条数')
  assert.equal(session.seq, before + 4, '应写入 start/summary/替换消息/end 四条事件')

  const types = session.log.slice(before).map(event => event.type)
  assert.deepEqual(types, ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'])

  const summary = session.log[before + 1]
  assert.ok(summary.data.summary[0].text.startsWith(TRUNCATE_SUMMARY_PREFIX))

  const replacement = session.log[before + 2]
  assert.deepEqual(replacement.surfaceOp.op, 'replace')
  assert.equal(replacement.surfaceOp.startSeq, 2, '起点是第一个非 system 节点')
  assert.equal(replacement.surfaceOp.endSeq, 3, '终点是 surface 尾节点')
}

// ── /excerpt 拒绝路径 ─────────────────────────────────────────────────
{
  const { ctx, commands } = fakeCtx()
  apply(ctx, {})

  const busy = fakeAgentSession([
    { type: 'system/message', surfaceOp: 'append', data: { message: { content: [] } } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: { message: { role: 'user', content: [] } } },
  ])
  const busyResult = await commands[0].handler({ agent: { session: busy }, rawInput: '', commandId: 'c' })
  assert.equal(busyResult.kind, 'error')
  assert.ok(busyResult.text.includes('回合仍在进行'))

  const idle = seededSession()
  const compaction = fakeAgentSession([
    { type: 'system/message', surfaceOp: 'append', data: { message: { content: [] } } },
    { type: 'user/message', surfaceOp: 'append', data: { message: { role: 'user', content: [] } } },
    { type: 'compaction/start', data: {} },
  ])
  const lockedResult = await commands[0].handler({ agent: { session: compaction }, rawInput: '', commandId: 'c' })
  assert.equal(lockedResult.kind, 'error')
  assert.ok(lockedResult.text.includes('压缩正在进行'))

  const badArgs = await commands[0].handler({ agent: { session: idle }, rawInput: '--upto', commandId: 'c' })
  assert.equal(badArgs.kind, 'error')
  assert.ok(badArgs.text.includes('用法'))

  const onlySystem = fakeAgentSession([{ type: 'system/message', surfaceOp: 'append', data: { message: { content: [] } } }])
  const emptyResult = await commands[0].handler({ agent: { session: onlySystem }, rawInput: '', commandId: 'c' })
  assert.equal(emptyResult.kind, 'error')
  assert.ok(emptyResult.text.includes('没有可截断的内容'))
}

// ── 重复截断护栏 ─────────────────────────────────────────────────────
{
  const { ctx, commands } = fakeCtx()
  apply(ctx, {})
  const session = seededSession()

  const first = await commands[0].handler({ agent: { session }, rawInput: '', commandId: 'c1' })
  assert.equal(first.kind, 'success')

  const second = await commands[0].handler({ agent: { session }, rawInput: '', commandId: 'c2' })
  assert.equal(second.kind, 'error', '已截断到最新位置时不应再次写入')
  assert.ok(second.text.includes('没有更多可截断的内容'), `实际提示：${second.text}`)
  assert.equal(
    session.log.filter(event => event.type === 'compaction/start').length,
    1,
    '被护栏拒绝时不得留下第二条 start',
  )
}

// ── 找回工具：状态 / 检索 / 展开 ─────────────────────────────────────
{
  const { ctx, tools } = fakeCtx()
  apply(ctx, {})
  const session = seededSession()

  // 1. 尚未截断：状态清单说明没有截断
  const before = String(await tools[0].execute({}, { agent: { session } }))
  assert.ok(before.includes('没有发生过截断'), `实际：${before}`)
  assert.ok(before.includes('历史消息共'), '状态清单要报历史规模')

  // 2. 执行一次截断
  const { ctx: ctx2, commands } = fakeCtx()
  apply(ctx2, {})
  await commands[0].handler({ agent: { session }, rawInput: '', commandId: 'cmd-1' })
  const summaryEvent = session.log.find(event => event.type === 'compaction/summary')
  const checkpointEvent = session.log.find(event => event.type === 'user/message' && event.surfaceOp?.op === 'replace')
  const range = summaryEvent.data.shadowedRange
  const rangeText = range.start === range.end ? `seq ${range.start}` : `seq ${range.start}–${range.end}`
  const expectedScope = `范围：${rangeText}，本地时间 ${formatCheckpointTime(session.eventAt(range.start).time)}`
    + ` 至 ${formatCheckpointTime(session.eventAt(range.end).time)}。`
  assert.ok(summaryEvent.data.summary[0].text.includes(expectedScope), `宿主摘要应带范围：${summaryEvent.data.summary[0].text}`)
  assert.equal(checkpointEvent.data.content[0].text, summaryEvent.data.summary[0].text, '检查点正文与摘要范围一致')

  // 3. 状态清单报告次数与时间
  const status = String(await tools[0].execute({}, { agent: { session } }))
  assert.ok(status.includes('共 1 次截断'), `实际：${status}`)
  assert.ok(status.includes('第 1 次'), '应逐条列出每次截断')

  // 4. 关键词检索能读回被截断的原文
  const searched = String(await tools[0].execute({ query: '你好' }, { agent: { session } }))
  assert.ok(searched.includes('你好'), '应能读回用户消息原文')
  assert.ok(searched.includes('你好呀'), '应能读回助手消息原文')
  assert.ok(searched.includes('[#'), '结果必须带稳定的 #seq')

  // 5. 无匹配必须明说，不得静默回退
  const miss = String(await tools[0].execute({ query: '绝对不存在的词' }, { agent: { session } }))
  assert.ok(miss.includes('未匹配到任何内容'), `实际：${miss}`)

  // 6. 分页
  const paged = String(await tools[0].execute({ query: '你好', limit: 1 }, { agent: { session } }))
  assert.ok(paged.includes('还有'), '应提示还有未显示内容')

  // 7. cursor 展开
  const expanded = String(await tools[0].execute(
    { cursor: '2', before: 1, after: 1, scope: 'all' },
    { agent: { session } },
  ))
  assert.ok(expanded.includes('← 定位点'), `实际：${expanded}`)

  // 8. 非法时间必须报错
  const badTime = String(await tools[0].execute({ from: '昨天' }, { agent: { session } }))
  assert.ok(badTime.includes('无法识别的时间'), `实际：${badTime}`)

  // 9. 无 agent 时降级
  assert.ok(String(await tools[0].execute({}, {})).includes('找不到发起调用的会话'))
}

// ── 截断上限：设置、合并、fail-open、多 system 增量可截断 ─────────────
{
  const { configureSessionRecords } = await import('../index.js')
  const { FLOOR_RECORD_TYPE } = await import('../floor.js')

  const OPEN = '<system-reminder>'
  const CLOSE = '</system-reminder>'

  /** 造一条工作区指令消息（真实形状：data 就是消息本身）。 */
  const instruction = (path, text, digest, action = 'set') => ({
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'agent-instructions',
      form: 'instructions',
      changes: [{ action, scope: path, path, digest }],
    },
  })

  const baselineText = [
    OPEN,
    'The following workspace instructions may be relevant to your work.',
    '',
    'Instructions from: AGENTS.md',
    '',
    'goal: ship',
    CLOSE,
  ].join('\n')

  const updateText = [
    OPEN,
    'Updated instructions from: AGENTS.md',
    '',
    'This file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.',
    '',
    'goal: ship faster',
    CLOSE,
  ].join('\n')

  /** 带两份工作区指令（基线 + 更新）且回合已结束的会话。 */
  const sessionWithInstructions = (update) => fakeAgentSession([
    { type: 'system/message', surfaceOp: 'append', data: { message: { role: 'system', content: [] } } },
    { type: 'user/message', surfaceOp: 'append', data: instruction('AGENTS.md', baselineText, 'd1') },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '你好' }] } },
    { type: 'assistant/message', surfaceOp: 'append', data: { message: { role: 'assistant', content: [] } } },
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: instruction('AGENTS.md', update, 'd2', 'replace') },
    { type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '继续' }] } },
  ])

  // 记录必须真的落进会话日志，否则第二次调用读不到刚设的上限
  configureSessionRecords({
    appendPluginRecord: (session, type, data) => session.append(type, data).seq,
    pluginRecordOf: event => (event?.type === FLOOR_RECORD_TYPE
      ? { type: event.type, data: event.data }
      : undefined),
  })

  // 1. 设置上限只写记录，不触发截断
  {
    const { ctx, commands } = fakeCtx()
    apply(ctx, {})
    const session = seededSession()
    const before = session.seq

    const result = await commands[0].handler({ agent: { session }, rawInput: '--floor prompt', commandId: 'c1' })
    assert.equal(result.kind, 'success', `期望成功，实际：${result.text}`)
    assert.ok(result.text.includes('prompt'), '结果应回报设置的上限')
    assert.deepEqual(
      session.log.slice(before).map(event => event.type),
      [FLOOR_RECORD_TYPE],
      '设置上限只应写入一条记录',
    )
    assert.equal(
      session.log.some(event => event.type === 'compaction/start'),
      false,
      '设置上限不得触发截断',
    )
  }

  // 2. 无锚点 + 开关开：从系统提示词之后截断，指令作为一条最新消息接在检查点之后
  //
  // 不能把起点停在指令位置：指令注入在回合 pre-step，首条用户消息已经写入日志，
  // 指令节点排在它之后，停在指令处会把首条消息一起留下。
  {
    const { ctx, commands } = fakeCtx()
    apply(ctx, {})
    const session = sessionWithInstructions(updateText)

    const setResult = await commands[0].handler({ agent: { session }, rawInput: '--floor prompt', commandId: 'c2' })
    assert.equal(setResult.kind, 'success', `设置上限失败：${setResult.text}`)

    const result = await commands[0].handler({ agent: { session }, rawInput: '', commandId: 'c2b' })
    assert.equal(result.kind, 'success', `期望成功，实际：${result.text}`)
    assert.ok(result.text.includes('已合并'), `结果应说明合并，实际：${result.text}`)

    const checkpoint = session.log.find(event => event.type === 'user/message'
      && event.data?.source?.kind === 'compact-checkpoint')
    assert.notEqual(checkpoint, undefined, '必须写入检查点')
    assert.equal(checkpoint.surfaceOp.startSeq, 1, '截断必须从系统提示词之后开始，才能清掉首条用户消息')

    // 取最后一条：基线本身也是 append 进来的指令消息。
    const carried = session.log.filter(event => event.type === 'user/message'
      && event.data?.source?.kind === 'agent-instructions'
      && event.surfaceOp === 'append').at(-1)
    assert.notEqual(carried, undefined, '指令必须作为一条消息重新接上')
    const carriedText = String(carried.data.content?.[0]?.text ?? '')
    assert.ok(carriedText.includes('goal: ship faster'), '携带的必须是最新内容')
    assert.equal(carriedText.includes('goal: ship\n'), false, '不得留下旧内容')
    assert.equal(carried.data.source.changes[0].digest, 'd2', '必须带最新 digest，否则宿主会再注入一份')

    assert.ok(
      session.log.some(event => event.type === 'compaction/start'),
      '携带指令之后仍要执行截断',
    )
  }

  // 3. 合并失败 → 退回「原样携带最新那份」，不写回头部
  {
    const { ctx, commands } = fakeCtx()
    apply(ctx, {})
    const session = sessionWithInstructions('格式不认识的一段文本，无法分段')

    await commands[0].handler({ agent: { session }, rawInput: '--floor prompt', commandId: 'c3' })
    const result = await commands[0].handler({ agent: { session }, rawInput: '', commandId: 'c3b' })
    assert.equal(result.kind, 'success', `期望成功，实际：${result.text}`)
    assert.equal(
      session.log.some(event => event.type === 'user/message'
        && event.surfaceOp?.op === 'replace'
        && event.surfaceOp.startSeq === 1
        && event.data?.source?.kind !== 'compact-checkpoint'),
      false,
      '不再写回头部：头部已在截断区间内',
    )
    assert.ok(session.log.some(event => event.type === 'compaction/start'))
  }

  // 3b. 首条用户消息排在指令之前（真实顺序）：截断必须连它一起清掉
  //
  // 实测会话 5d36290b：seq 10 是首条用户消息，seq 11 才是 AGENTS.md 注入。
  // 起点若停在指令位置，首条消息就会被留下。
  {
    const { ctx, commands } = fakeCtx()
    apply(ctx, {})
    const session = fakeAgentSession([
      { type: 'system/message', surfaceOp: 'append', data: { message: { role: 'system', content: [] } } },
      { type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '第一句话' }] } },
      {
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          role: 'user',
          content: [{ type: 'text', text: updateText }],
          source: {
            kind: 'agent-instructions',
            form: 'instructions',
            changes: [{ action: 'set', scope: 'workspace', path: 'AGENTS.md', digest: 'd1' }],
          },
        },
      },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', surfaceOp: 'append', data: { message: { role: 'assistant', content: [] } } },
      { type: 'turn/end', data: { turn: 1 } },
    ])

    const result = await commands[0].handler({ agent: { session }, rawInput: '', commandId: 'c3c' })
    assert.equal(result.kind, 'success', `期望成功，实际：${result.text}`)

    const checkpoint = session.log.find(event => event.type === 'user/message'
      && event.data?.source?.kind === 'compact-checkpoint')
    assert.notEqual(checkpoint, undefined, '必须写入检查点')
    assert.equal(checkpoint.surfaceOp.startSeq, 1, '首条用户消息必须被截掉，而不是留在指令之前')
  }

  // 4. 多个 system 节点（完整头 + 追加的动态提示词增量）→ 照常截断；
  //    截断事务写标准 compaction/summary，宿主在下一次模型请求前重建完整系统提示词。
  {
    const { ctx, commands } = fakeCtx()
    apply(ctx, {})
    const session = fakeAgentSession([
      {
        type: 'system/message',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'sys-head',
            role: 'system',
            content: [{ type: 'text', text: '完整系统提示词 v1' }],
            source: {
              kind: 'system-prompt',
              sections: [{ name: 'harness:identity', order: -1000, state: 'active', contentIndex: 0 }],
            },
          },
        },
      },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '第一问' }], source: { kind: 'user' } } },
      {
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'a1',
            role: 'assistant',
            content: [{ type: 'text', text: '第一答' }],
            source: { kind: 'model', provider: 'verify', model: 'verify' },
          },
          stream: [],
        },
      },
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: 'completed' } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'step/start', data: { turn: 2, step: 1 } },
      {
        type: 'system/message',
        surfaceOp: 'append',
        data: {
          turn: 2,
          step: 1,
          message: {
            id: 'sys-delta',
            role: 'system',
            content: [
              { type: 'text', text: 'The following replaces the earlier instructions from tools:sdk.' },
              { type: 'text', text: '新 tools:sdk（含新增的豆包语音工具）' },
            ],
            source: {
              kind: 'system-prompt',
              sections: [{ name: 'tools:sdk', order: 5000, state: 'active', contentIndex: 1, noticeIndex: [0] }],
            },
          },
        },
      },
      { type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '第二问' }], source: { kind: 'user' } } },
      {
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          turn: 2,
          step: 1,
          message: {
            id: 'a2',
            role: 'assistant',
            content: [{ type: 'text', text: '第二答' }],
            source: { kind: 'model', provider: 'verify', model: 'verify' },
          },
          stream: [],
        },
      },
      { type: 'step/end', data: { turn: 2, step: 1 } },
      { type: 'turn/end', data: { turn: 2, reason: 'completed' } },
    ])

    const anchored = await commands[0].handler({ agent: { session }, rawInput: '--anchor 4', commandId: 'c4a' })
    assert.equal(anchored.kind, 'success', `设置锚点应成功，实际：${anchored.text}`)
    const before = session.seq
    const result = await commands[0].handler({ agent: { session }, rawInput: '--upto 11', commandId: 'c4b' })
    assert.equal(result.kind, 'success', `多 system 增量时应允许截断，实际：${result.text}`)
    assert.equal(result.text.includes('in-history'), false, '成功结果不得再报 in-history 拒绝')

    const checkpoint = session.log.find(event => event.type === 'user/message'
      && event.data?.source?.kind === 'compact-checkpoint')
    assert.notEqual(checkpoint, undefined, '必须写入检查点')
    assert.deepEqual(checkpoint.surfaceOp, { op: 'replace', startSeq: 9, endSeq: 11 }, '截断区间应覆盖锚点之后的消息及追加的 system 增量')
    assert.ok(checkpoint.sourceEventSeqs.includes(9), '被覆盖的追加 system 节点必须列入 sourceEventSeqs')

    const appended = session.log.slice(before)
    assert.deepEqual(
      appended.map(event => event.type),
      ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'],
      '必须写标准压缩生命周期；summary 是宿主在下一次请求前重建系统提示词的触发点',
    )
    const summary = appended.find(event => event.type === 'compaction/summary')
    assert.ok(JSON.stringify(summary.data.summary).includes(TRUNCATE_SUMMARY_PREFIX), 'summary 仍是本插件标准截断摘要')
    assert.deepEqual(
      session.surface.nodes,
      [0, 3, 4, checkpoint.seq],
      '旧头与锚点前内容保留；追加 system 增量随区间被检查点覆盖，宿主下一次请求重建完整头',
    )
  }
}

// ── 开关 + 锚点：设置期校验与分流 ───────────────────────────────────
{
  const { configureSessionRecords } = await import('../index.js')
  const { FLOOR_RECORD_TYPE } = await import('../floor.js')

  const OPEN = '<system-reminder>'
  const CLOSE = '</system-reminder>'

  const instruction = (text, digest, action) => ({
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'agent-instructions', form: 'instructions', changes: [{ action, scope: 'AGENTS.md', path: 'AGENTS.md', digest }] },
  })

  const baseline = [OPEN, 'Instructions from: AGENTS.md', '', 'goal: ship', CLOSE].join('\n')
  const update = [OPEN, 'Updated instructions from: AGENTS.md', '', 'This file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.', '', 'goal: ship faster', CLOSE].join('\n')

  /** 系统 + 指令基线与更新 + 两轮对话，回合已闭合。 */
  const buildSession = () => fakeAgentSession([
    { type: 'system/message', surfaceOp: 'append', data: { message: { role: 'system', content: [] } } },
    { type: 'user/message', surfaceOp: 'append', data: instruction(baseline, 'd1', 'set') },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '你好' }] } },
    { type: 'assistant/message', surfaceOp: 'append', data: { message: { role: 'assistant', content: [] } } },
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: instruction(update, 'd2', 'replace') },
    { type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '继续' }] } },
  ])

  configureSessionRecords({
    appendPluginRecord: (session, type, data) => session.append(type, data).seq,
    pluginRecordOf: event => (event?.type === FLOOR_RECORD_TYPE ? { type: event.type, data: event.data } : undefined),
  })

  // 1. 设置期校验：锚点不在可见上下文里 → 当场失败且不写记录
  {
    const { ctx, commands } = fakeCtx()
    apply(ctx, {})
    const session = buildSession()
    const before = session.seq
    const result = await commands[0].handler({ agent: { session }, rawInput: '--anchor 99', commandId: 'v1' })
    assert.equal(result.kind, 'error', `期望当场报错，实际：${result.text}`)
    assert.ok(result.text.includes('不在当前可见上下文'), result.text)
    assert.equal(session.seq, before, '校验失败时不得写记录')
  }

  // 2. 设置锚点：记录里带上轮次
  {
    const { ctx, commands } = fakeCtx()
    apply(ctx, {})
    const session = buildSession()
    const result = await commands[0].handler({ agent: { session }, rawInput: '--anchor 3', commandId: 'v2' })
    assert.equal(result.kind, 'success', result.text)
    const record = session.log.filter(event => event.type === FLOOR_RECORD_TYPE).at(-1)
    assert.notEqual(record, undefined)
    assert.equal(record.data.at, 3)
    assert.equal(record.data.keepPrompt, true)
    assert.equal(record.data.turn, 1, '轮次应由宿主算好存下来')
    assert.ok(result.text.includes('第 1 轮'), result.text)
  }

  // 3. 有锚点 + 最新指令在锚点之后：头部不动，差异追加到检查点之后
  {
    const { ctx, commands } = fakeCtx()
    apply(ctx, {})
    const session = buildSession()
    await commands[0].handler({ agent: { session }, rawInput: '--anchor 3', commandId: 'v3a' })
    const result = await commands[0].handler({ agent: { session }, rawInput: '', commandId: 'v3b' })
    assert.equal(result.kind, 'success', result.text)
    assert.ok(result.text.includes('提示词差异'), result.text)

    const replacedBaseline = session.log.some(event => event.type === 'user/message'
      && event.surfaceOp?.op === 'replace' && event.surfaceOp.startSeq === 1)
    assert.equal(replacedBaseline, false, '有锚点时不得改写头部（会打掉前缀缓存）')

    const appended = session.log.filter(event => event.type === 'user/message'
      && event.data?.source?.kind === 'agent-instructions'
      && event.surfaceOp === 'append').at(-1)
    assert.notEqual(appended, undefined, '必须追加一条指令更新')
    assert.equal(appended.data.source.changes[0].digest, 'd2', '必须带最新 digest，否则宿主会再注入一份')
    const body = String(appended.data.content?.[0]?.text ?? '')
    assert.ok(body.includes('+ goal: ship faster'), '追加内容应是差异而不是无法辨认的全文')
  }

  // 4. 开关关闭：不合并也不追加
  {
    const { ctx, commands } = fakeCtx()
    apply(ctx, {})
    const session = buildSession()
    await commands[0].handler({ agent: { session }, rawInput: '--keep-prompt off', commandId: 'v4a' })
    const result = await commands[0].handler({ agent: { session }, rawInput: '', commandId: 'v4b' })
    assert.equal(result.kind, 'success', result.text)
    assert.equal(
      session.log.some(event => event.type === 'user/message' && event.data?.source?.kind === 'agent-instructions' && event.surfaceOp === 'append' && event.seq > 7),
      false,
      '关闭时不得追加指令更新',
    )
  }
}

// ── 记录 API 解析：优先 session-store，回退 dsh-session ────────────────
{
  const { readFileSync } = await import('node:fs')
  const { sessionRecordsFrom } = await import('../index.js')

  // 形状不对的模块返回 undefined
  assert.equal(sessionRecordsFrom(undefined), undefined)
  assert.equal(sessionRecordsFrom({}), undefined)
  assert.equal(sessionRecordsFrom({ appendPluginRecord: () => {} }), undefined)

  // 两个函数都在时取出
  const append = () => 1
  const of = () => null
  assert.deepEqual(sessionRecordsFrom({ appendPluginRecord: append, pluginRecordOf: of }), {
    appendPluginRecord: append,
    pluginRecordOf: of,
  })

  // 候选顺序：session-store 必须在 dsh-session 之前
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const storeAt = source.indexOf('@deepseek-ai/dsh-session-store')
  const sessionAt = source.indexOf("'@deepseek-ai/dsh-session'")
  assert.ok(storeAt > -1, '必须尝试 @deepseek-ai/dsh-session-store')
  assert.ok(sessionAt > -1, '必须保留 @deepseek-ai/dsh-session 回退')
  assert.ok(storeAt < sessionAt, 'session-store 必须排在 dsh-session 之前')
}

// ── 清单：0.3.0-rc.2 兼容与发布文件完整 ──────────────────────────────
{
  const { readFileSync } = await import('node:fs')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(pkg.engines.dsh.includes('>=0.2.2-rc.5'), `engines.dsh 应覆盖 0.2.2-rc.5：${pkg.engines.dsh}`)
  assert.equal(pkg.engines.dsh.includes('0.3.0-0'), false, 'engines.dsh 不得再把 0.3.0 预发布挡在外面')
  assert.ok(pkg.peerDependencies['@deepseek-ai/dsh-session-store'], '必须声明会话存储包 peer')
  assert.equal(pkg.files.includes('diff.js'), true, 'files 必须包含 diff.js')
  // index.js 的本地 import 都要进 files
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const local = [...source.matchAll(/from '\.\/([a-z-]+\.js)'/gu)].map(m => m[1])
  for (const file of new Set(local)) {
    assert.equal(pkg.files.includes(file), true, `files 缺少 ${file}`)
  }
}

// ── tools 服务晚就绪：用 ctx.inject 等它（0.3.0 实测找回工具丢失） ────────
{
  const { apply } = await import('../index.js')
  const registered = []
  let injectedDeps
  const ctx = {
    commands: { register: () => () => {} },
    // 模拟 0.3.0 启动时 apply 那一刻 tools 还没就绪
    get: () => undefined,
    inject: (deps, cb) => {
      injectedDeps = deps
      cb({ tools: { register: definition => { registered.push(definition); return () => {} } } })
    },
  }
  apply(ctx, {})
  assert.deepEqual(injectedDeps, ['tools'], '必须声明对 tools 服务的依赖')
  assert.equal(registered.length, 1, 'tools 就绪后应注册找回工具')
  assert.equal(registered[0].name, 'session_excerpt_recall')
}

console.log('host.test.mjs: OK')
