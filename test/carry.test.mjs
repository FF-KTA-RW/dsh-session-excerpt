import assert from 'node:assert/strict'
import {
  CARRY_USAGE,
  CARRY_RECORD_TYPE,
  CARRY_TITLE_SUFFIX,
  CarrySeedError,
  buildCarrySeed,
  carryTitle,
  parseCarryArgs,
  toolCallIdOf,
} from '../carry.js'
import { apply } from '../index.js'

// ══════════════════════════════════════════════════════════════════
// 纯函数：carryTitle / buildCarrySeed
// ══════════════════════════════════════════════════════════════════

/** 给测试事件补上 seq/time。 */
const log = events => events.map((event, seq) => ({ seq, time: 1_700_000_000_000 + seq * 10, ...event }))

/** 固定 id 生成器：m1, m2… / c1, c2…，便于断言且不依赖随机。 */
const ids = () => {
  let m = 0
  let c = 0
  return { createMessageId: () => `m${++m}`, createCallId: () => `c${++c}` }
}

const userText = id => ({ role: 'user', id: id ?? 'old-user', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: '你好' }] })
const asst = (id, content, extra = {}) => ({
  role: 'assistant', id: id ?? 'old-asst',
  source: { kind: 'model', provider: 'p', model: 'm', replayState: { r: 1 } },
  content, ...extra,
})
const call = (id, name = 'run_code') => ({ type: 'tool-call', id, name, arguments: '{"code":"1+1"}' })
const result = (id, callId) => ({
  role: 'tool', id: id ?? 'old-tool', source: { kind: 'tool', callId }, toolCallId: callId,
  content: [{ type: 'text', text: `结果 ${callId}` }],
})
const SURFACE_TYPES = ['system/message', 'user/message', 'assistant/message', 'tool/result']
const surfaceOf = events => events.filter(e => SURFACE_TYPES.includes(e.type)).map(e => e.seq)

// ── 标题 ───────────────────────────────────────────────────────────
{
  assert.equal(CARRY_TITLE_SUFFIX, '（延续重组）')
  assert.equal(carryTitle('会话截断插件'), '会话截断插件（延续重组）')
  assert.equal(carryTitle('  带空格  '), '带空格（延续重组）')
  assert.equal(carryTitle(''), undefined)
  assert.equal(carryTitle('   '), undefined)
  assert.equal(carryTitle(undefined), undefined)
  assert.equal(carryTitle(null), undefined)
}

// ── 只复制对话与工具：系统提示词、注入提醒、检查点都不带 ──────────────
{
  const events = log([
    { type: 'system/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '系统' }] } } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: userText() },
    { type: 'user/message', surfaceOp: 'append', data: { role: 'user', id: 'instr', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: '指令' }] } },
    { type: 'user/message', surfaceOp: 'append', data: { role: 'user', id: 'ctx', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '提醒' }] } },
    { type: 'user/message', surfaceOp: 'append', data: { role: 'user', id: 'cp', source: { kind: 'compact-checkpoint', compactionId: 'x' }, content: [{ type: 'text', text: '[session-excerpt] 已截断' }] } },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: asst(undefined, [{ type: 'reasoning', text: '想' }, { type: 'text', text: '你好呀' }]), stream: [{ type: 'chunk' }], usage: { inputTokens: 3, outputTokens: 2 } } },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const surface = surfaceOf(events)
  const snapshot = JSON.stringify(events)
  const built = buildCarrySeed({ nodes: surface, events, title: '原标题（延续重组）', sourceSessionId: 'session-src', ...ids() })
  assert.deepEqual(built.events.map(e => e.type), [
    'turn/start', 'step/start', 'system/message', 'session/title', 'user/message', 'assistant/message', 'step/end', 'turn/end',
    CARRY_RECORD_TYPE,
  ])
  assert.equal(built.kept, 2, '只保留 1 条用户发言 + 1 条助手回答')
  assert.equal(built.dropped, 0)
  assert.equal(built.turns, 1)
  assert.equal(built.title, '原标题（延续重组）')

  const head = built.events[2]
  assert.deepEqual(head.data.message.content, [], '空 system 头占住 node 0')
  assert.equal(head.data.message.role, 'system')
  assert.equal(head.data.message.source.kind, 'system-prompt')
  assert.equal(head.data.message.id, 'm1')
  assert.equal(head.surfaceOp, 'append')

  const title = built.events[3]
  assert.deepEqual(title.data, { title: '原标题（延续重组）', messageSeqs: [], source: { kind: 'user' } })

  const user = built.events[4]
  assert.equal(user.data.id, 'm2', '消息 id 重新生成')
  assert.deepEqual(user.data.content, [{ type: 'text', text: '你好' }])
  assert.equal(user.data.source.kind, 'user')
  assert.equal(user.surfaceOp, 'append')

  const assistant = built.events[5]
  assert.equal(assistant.data.message.id, 'm3')
  assert.deepEqual(assistant.data.message.content, [{ type: 'reasoning', text: '想' }, { type: 'text', text: '你好呀' }])
  assert.deepEqual(assistant.data.stream, [], '历史流不复制')
  assert.deepEqual(assistant.data.usage, { inputTokens: 3, outputTokens: 2 })
  assert.deepEqual(assistant.data.message.source, { kind: 'model', provider: 'p', model: 'm', replayState: { r: 1 } })
  assert.equal(assistant.data.turn, 1)
  assert.equal(assistant.data.step, 1)

  const last = built.events.at(-1)
  assert.equal(last.type, CARRY_RECORD_TYPE)
  assert.equal(last.ignorable, true)
  assert.deepEqual(last.data, { sourceSessionId: 'session-src' })
  assert.equal(JSON.stringify(events), snapshot, '不得修改源事件')
  assert.equal(built.events.some(e => e.data?.message?.content?.some?.(b => b.type === 'text' && ['指令', '提醒', '已截断', '系统'].includes(b.text))), false, '注入与系统内容不带入')
}

// ── 无对话/全为空：报 CarrySeedError；无 title 不写 title 事件；无 sourceSessionId 不写记录 ──
{
  const onlySystem = log([
    { type: 'system/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { role: 'system', id: 's', content: [] } } },
    { type: 'user/message', surfaceOp: 'append', data: { role: 'user', id: 'i', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'x' }] } },
  ])
  assert.throws(() => buildCarrySeed({ nodes: [0, 1], events: onlySystem }), error => error instanceof CarrySeedError && error.message.includes('没有可延续的对话'))
  assert.throws(() => buildCarrySeed({ nodes: [], events: onlySystem }), CarrySeedError)
  assert.throws(() => buildCarrySeed({ nodes: [0], events: 'x' }), TypeError)
  assert.throws(() => buildCarrySeed(null), TypeError)

  const events = log([
    { type: 'turn/start', data: { turn: 3 } },
    { type: 'step/start', data: { turn: 3, step: 2 } },
    { type: 'user/message', surfaceOp: 'append', data: userText('u1') },
    { type: 'step/end', data: { turn: 3, step: 2 } },
    { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } },
  ])
  const built = buildCarrySeed({ nodes: [2], events, createMessageId: () => 'm-new', createCallId: () => 'c-new' })
  assert.deepEqual(built.events.map(e => e.type), ['turn/start', 'step/start', 'system/message', 'user/message', 'step/end', 'turn/end'])
  assert.equal(built.title, undefined)
  assert.equal(built.events.some(e => e.type === 'session/title' || e.type === CARRY_RECORD_TYPE), false)
  assert.equal(built.events[4].data.step, 1, '步骤重排为 1')
  assert.equal(built.events[0].data.turn, 1, '回合重排为 1')
  assert.equal(built.events.at(-1).data.reason.kind, 'completed')
}

// ── 工具调用配对：无效 call 块删掉，id 与引用重映射，meta/error 原样保留 ──
{
  const events = log([
    { type: 'turn/start', data: { turn: 7 } },
    { type: 'step/start', data: { turn: 7, step: 4 } },
    { type: 'user/message', surfaceOp: 'append', data: userText('u1') },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 7, step: 4, message: asst('a1', [{ type: 'reasoning', text: '想' }, call('call_old_1'), call('call_old_missing')]), stream: [] } },
    { type: 'tool/call', data: { turn: 7, step: 4, callId: 'call_old_1', name: 'run_code', arguments: '{"code":"1+1"}' } },
    { type: 'tool/call', data: { turn: 7, step: 4, callId: 'call_old_missing', name: 'run_code', arguments: '{"code":"2+2"}' } },
    { type: 'tool/result', surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 7, step: 4, message: result('t1', 'call_old_1'), meta: { diff: { a: 1 } }, error: { name: 'X', code: 'Y' } } },
    { type: 'step/end', data: { turn: 7, step: 4 } },
    { type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } },
  ])
  const built = buildCarrySeed({ nodes: [2, 3, 6], events, ...ids() })
  assert.deepEqual(built.events.map(e => e.type), ['turn/start', 'step/start', 'system/message', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'step/end', 'turn/end'])
  const assistant = built.events[4]
  assert.deepEqual(assistant.data.message.content.map(b => b.type === 'tool-call' ? b.id : b.type), ['reasoning', 'c1'], '缺结果的调用块被删掉并重编号')
  const toolCall = built.events[5]
  assert.deepEqual(toolCall.data, { turn: 1, step: 1, callId: 'c1', name: 'run_code', arguments: '{"code":"1+1"}' })
  const toolResult = built.events[6]
  assert.deepEqual(toolResult.sourceEventSeqs, [toolCall.seq], '引用新的 tool/call seq')
  assert.equal(toolResult.data.message.toolCallId, 'c1')
  assert.equal(toolResult.data.message.source.callId, 'c1')
  assert.equal(toolResult.data.message.id, 'm4')
  assert.deepEqual(toolResult.data.meta, { diff: { a: 1 } }, 'meta 原样保留')
  assert.deepEqual(toolResult.data.error, { name: 'X', code: 'Y' }, 'error 原样保留')
  assert.equal(toolResult.data.message.isError, undefined, '没有 isError 就不带')
  assert.equal(toolResult.data.message.content[0].text, '结果 call_old_1', '结果内容原样（仅 id 重映射）')
  assert.equal(built.kept, 3)
  assert.equal(built.dropped, 1, '一个无效调用块')
  assert.equal(built.turns, 1)
  assert.equal(toolResult.data.turn, 1)
  assert.equal(toolResult.data.step, 1)
  assert.equal(toolCall.data.turn, 1)
  assert.equal(toolCall.data.step, 1)
  assert.equal(toolResult.time, events[6].time, '复制事件沿用源消息时间')
  assert.equal(toolCall.time, assistant.time, 'tool/call 与所属助手消息同一时间')
}

// ── 孤儿结果 / 只有无效调用块的助手消息 / 全部残缺 → 报错 ──────────────
{
  const events = log([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: userText('u1') },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: asst('a1', [{ type: 'text', text: '保留我' }]), stream: [] } },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 2, message: asst('a2', [call('call_lone')]), stream: [] } },
    { type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 2, message: result('t1', 'call_orphan') } },
    { type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 3, message: result('t2', 'call_nowhere') } },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const built = buildCarrySeed({ nodes: [2, 3, 4, 5, 6], events, ...ids() })
  assert.equal(built.title, undefined)
  assert.deepEqual(built.events.filter(e => e.type === 'assistant/message').map(e => e.data.message.id), ['m3'], '全为无效调用的助手消息整条丢弃')
  assert.equal(built.events.some(e => e.type === 'tool/result' || e.type === 'tool/call'), false)
  assert.equal(built.dropped, 3, '助手消息 1 + 孤儿结果 2')
  assert.equal(built.kept, 2)
  assert.equal(toolCallIdOf(events[5]), 'call_orphan')
  assert.equal(toolCallIdOf(events[5].data), 'call_orphan', 'toolCallIdOf 也兼容直接传 data')

  const allBad = log([
    { type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: result('t1', 'call_x') } },
  ])
  assert.throws(() => buildCarrySeed({ nodes: [0], events: allBad }), error => error instanceof CarrySeedError && error.message.includes('都不完整'))
}

// ── 多回合多步骤重排；同回合内多个用户消息同 step；时间非递减 ──────────
{
  const events = log([
    { type: 'turn/start', data: { turn: 5 } },
    { type: 'step/start', data: { turn: 5, step: 3 } },
    { type: 'user/message', surfaceOp: 'append', data: userText('u1') },
    { type: 'user/message', surfaceOp: 'append', data: { ...userText('u2'), content: [{ type: 'text', text: '补充一句' }] } },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 5, step: 3, message: asst('a1', [{ type: 'text', text: '答一' }, call('call_a')]), stream: [] } },
    { type: 'tool/call', data: { turn: 5, step: 3, callId: 'call_a', name: 'run_code', arguments: '{}' } },
    { type: 'tool/result', surfaceOp: 'append', data: { turn: 5, step: 3, message: result('t1', 'call_a') } },
    { type: 'step/end', data: { turn: 5, step: 3 } },
    { type: 'step/start', data: { turn: 5, step: 4 } },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 5, step: 4, message: asst('a2', [{ type: 'text', text: '答二' }]), stream: [] } },
    { type: 'step/end', data: { turn: 5, step: 4 } },
    { type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 8 } },
    { type: 'step/start', data: { turn: 8, step: 2 } },
    { type: 'user/message', surfaceOp: 'append', data: { ...userText('u3'), content: [{ type: 'text', text: '第二回合' }] } },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 8, step: 2, message: asst('a3', [{ type: 'text', text: '答三' }]), stream: [] } },
    { type: 'step/end', data: { turn: 8, step: 2 } },
    { type: 'turn/end', data: { turn: 8, reason: { kind: 'completed' } } },
  ])
  // 时间乱序：把第二个助手消息的 time 改到很小，验证钳制为非递减。
  events[9].time = 1
  const built = buildCarrySeed({ nodes: [2, 3, 4, 6, 9, 14, 15], events, ...ids() })
  const steps = built.events.filter(e => e.type === 'step/start').map(e => `${e.data.turn}.${e.data.step}`)
  assert.deepEqual(steps, ['1.1', '1.2', '2.1'])
  const turns = built.events.filter(e => e.type === 'turn/start').map(e => e.data.turn)
  assert.deepEqual(turns, [1, 2])
  const users = built.events.filter(e => e.type === 'user/message')
  assert.deepEqual(users.map(u => u.data.content[0].text), ['你好', '补充一句', '第二回合'])
  const assts = built.events.filter(e => e.type === 'assistant/message')
  assert.deepEqual(assts.map(a => [a.data.turn, a.data.step]), [[1, 1], [1, 2], [2, 1]])
  const firstAsstAt = built.events.findIndex(e => e.type === 'assistant/message')
  const firstStepUsers = built.events.slice(0, firstAsstAt).filter(e => e.type === 'user/message')
  assert.equal(firstStepUsers.length, 2, '同一 step 里两个用户消息都在助手消息之前')
  const resultEvent = built.events.find(e => e.type === 'tool/result')
  assert.equal(resultEvent.data.step, 1)
  assert.deepEqual(resultEvent.sourceEventSeqs, [built.events.find(e => e.type === 'tool/call').seq])
  assert.equal(built.kept, 7)
  assert.equal(built.dropped, 0)
  assert.equal(built.turns, 2)
  const order = built.events.map(e => e.type)
  assert.ok(order.lastIndexOf('step/end') < order.lastIndexOf('turn/end'))
  for (let i = 1; i < built.events.length; i += 1) assert.ok(built.events[i].time >= built.events[i - 1].time, '时间非递减')
  for (let i = 0; i < built.events.length; i += 1) assert.equal(built.events[i].seq, i, 'seq 连续从 0')
  // 空 system 头只在第一个 step 出现一次
  assert.equal(built.events.filter(e => e.type === 'system/message').length, 1)
  assert.equal(built.events.find(e => e.type === 'system/message').seq, 2)
  // 附件引用原样保留
  {
    const withAttachment = log([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', surfaceOp: 'append', data: { role: 'user', id: 'u', source: { kind: 'user' }, content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: { id: 'sha256:abc', mediaType: 'image/png' } }] } },
    ])
    const b = buildCarrySeed({ nodes: [1], events: withAttachment, ...ids() })
    assert.deepEqual(b.events.find(e => e.type === 'user/message').data.content[1], { type: 'image', attachment: { id: 'sha256:abc', mediaType: 'image/png' } })
  }
}

// ══════════════════════════════════════════════════════════════════
// runCarry 编排（假 ctx / 假服务；只验证调用顺序、参数与错误路径）
// ══════════════════════════════════════════════════════════════════

/** 假 ctx：commands 记录注册项；services 供 ctx.get 返回。 */
function fakeCtx(services = {}) {
  const commands = []
  return {
    commands,
    ctx: {
      commands: { register: definition => { commands.push(definition); return () => {} } },
      get: key => services[key],
    },
  }
}

/** 一条能过 /carry 前置检查的假会话：一个完整回合（用户 → 助手）。 */
function carrySession(header, events) {
  const base = [
    { type: 'system/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '系统' }] } } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: userText('u1') },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: asst('a1', [{ type: 'text', text: '答' }]), stream: [] } },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', data: { title: '原标题', messageSeqs: [3], source: { kind: 'user' } } },
  ]
  const list = log([...base, ...(events ?? [])])
  const nodes = []
  for (const e of list) if (e.surfaceOp !== undefined) nodes.push(e.seq)
  return {
    header: { version: 4, id: 'session-src', createdAt: 1, cwd: 'D:\\work', isSeeded: false, agentPreset: 'cordis', ...header },
    events: list,
    get seq() { return list.length },
    eventAt: seq => list[seq],
    surface: { nodes },
  }
}

/** 假宿主服务：记录 create/createFromData/dispose/attach 的调用顺序。 */
function fakeServices(options = {}) {
  const calls = []
  const workspace = {
    id: 'ws1', path: 'D:\\work', sessionIds: options.sessionIds ?? ['session-src'],
    attachSession: async id => { calls.push(['attach', id]); if (options.attachError !== undefined) throw options.attachError },
  }
  const data = { marker: 'data' }
  return {
    calls,
    workspace,
    services: {
      sessionData: { create: async (header, opts) => { calls.push(['create', header, opts]); if (options.createError !== undefined) throw options.createError; return data } },
      agents: { createFromData: async (d, opts) => { calls.push(['createFromData', d, opts]); if (options.agentsError !== undefined) throw options.agentsError; return { agent: { session: {} }, dispose: async () => { calls.push(['dispose']); if (options.disposeError !== undefined) throw options.disposeError } } } },
      workspaceRegistry: { list: () => (options.noWorkspace ? [] : [workspace]) },
    },
  }
}

const carryOf = commands => commands.find(command => command.name === 'carry')
const invoke = (session, rawInput = '', commandId = 'cmd-carry') => ({ agent: { session }, rawInput, commandId })

// 注册与参数错误
{
  const { ctx, commands } = fakeCtx()
  apply(ctx, { descriptionLanguage: 'zh' })
  assert.equal(carryOf(commands).description, '延续重组：把当前保留的上下文复制为新会话')
  const session = carrySession()
  const r1 = await carryOf(commands).handler(invoke(session, ' --now'))
  assert.equal(r1.kind, 'error')
  assert.ok(r1.text.includes('用法：/carry'), '无效参数必须回用法文本')
  const r2 = await carryOf(commands).handler({ rawInput: '' })
  assert.equal(r2.kind, 'error')
  assert.ok(r2.text.includes('找不到当前会话'))
}

// 回合进行中 / 压缩锁 / 服务缺失 / 无工作区：都不创建
{
  const services = fakeServices()
  const { ctx, commands } = fakeCtx(services.services)
  apply(ctx, {})
  const busy = carrySession(null, [{ type: 'turn/start', data: { turn: 2 } }])
  const r = await carryOf(commands).handler(invoke(busy))
  assert.equal(r.kind, 'error')
  assert.ok(r.text.includes('当前回合仍在进行'))

  const locked = carrySession(null, [{ type: 'compaction/start', data: { compactionId: 'c', sourceCommandId: 'x' } }])
  const rLocked = await carryOf(commands).handler(invoke(locked))
  assert.equal(rLocked.kind, 'error')
  assert.ok(rLocked.text.includes('已有压缩正在进行'))

  const { ctx: bare, commands: bareCommands } = fakeCtx({})
  apply(bare, {})
  const rNoSvc = await carryOf(bareCommands).handler(invoke(carrySession()))
  assert.equal(rNoSvc.kind, 'error')
  assert.ok(rNoSvc.text.includes('不支持延续重组'))

  const rNoWs = await carryOf(commands).handler(invoke(carrySession()))
  assert.equal(rNoWs.kind, 'success', '同一 ctx 正常会话仍能创建（确保服务存在）')

  const { ctx: noWsCtx, commands: noWsCommands } = fakeCtx(fakeServices({ noWorkspace: true }).services)
  apply(noWsCtx, {})
  const rNoWs2 = await carryOf(noWsCommands).handler(invoke(carrySession()))
  assert.equal(rNoWs2.kind, 'error')
  assert.ok(rNoWs2.text.includes('找不到当前会话所属的工作区'))

  assert.equal(services.calls.filter(c => c[0] === 'create').length, 1, '只有合法的那次真正建了会话')
}

// 成功路径：create → createFromData → dispose → attach 的顺序与参数
{
  const { calls, services } = fakeServices()
  const { ctx, commands } = fakeCtx(services)
  apply(ctx, {})
  const session = carrySession()
  const before = calls.length
  const result = await carryOf(commands).handler(invoke(session))
  assert.equal(result.kind, 'success', result.text)
  const idMatch = /session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u.exec(result.text)
  assert.ok(idMatch !== null, '成功文本里必须带新会话 id: ' + result.text)
  const newId = idMatch[0]
  const mine = calls.slice(before).map(c => c[0])
  assert.deepEqual(mine, ['create', 'createFromData', 'dispose', 'attach'])
  const [, header, opts] = calls[before]
  assert.equal(header.id, newId)
  assert.equal(header.version, 4)
  assert.equal(header.cwd, 'D:\\work')
  assert.equal(header.isSeeded, false)
  assert.equal(header.agentPreset, 'cordis')
  assert.equal(typeof header.createdAt, 'number')
  assert.equal('parentSession' in header, false)
  assert.equal(header.id.startsWith('session-'), true)
  assert.ok(Array.isArray(opts.seed) && opts.seed.length > 0, 'create 必须带 seed')
  const seed = opts.seed
  assert.equal(seed.some(e => e.type === 'system/message' && e.data.message.content.length > 0), false, '不得带源系统提示词正文')
  assert.ok(seed.some(e => e.type === 'session/title' && e.data.title === '原标题（延续重组）'), '标题带后缀')
  assert.equal(seed.at(-1).type, 'plugin:session-excerpt/carry')
  assert.deepEqual(seed.at(-1).data, { sourceSessionId: 'session-src' })
  const [, dataArg, agentOpts] = calls[before + 1]
  assert.deepEqual(dataArg, { marker: 'data' }, 'createFromData 接收 create 返回的 data')
  assert.deepEqual(agentOpts, { mode: 'create' })
  assert.deepEqual(calls[before + 3], ['attach', newId])
  assert.ok(result.text.includes('已延续重组为新会话'), result.text)
  assert.ok(result.text.includes('保留 2 条消息'), result.text)
  assert.ok(result.text.includes('1 个回合'), result.text)
  assert.equal(result.text.includes('不完整片段'), false, '无丢弃时不提丢弃')

  // 源会话未被修改：仍是 8 条事件、无新增
  assert.equal(session.seq, 8)
  assert.equal(session.events.some(e => e.type === 'plugin:session-excerpt/carry'), false)
}

// 无 agentPreset 时不带该字段；仅按 cwd 匹配工作区；有丢弃时提示数量
{
  const services = fakeServices()
  const calls = services.calls
  const { ctx, commands } = fakeCtx(services.services)
  apply(ctx, {})
  // 直接重写工作区定位：sessionIds 不含源会话，只能按 cwd 匹配。
  const ws = { id: 'ws-cwd', path: 'D:\\work', sessionIds: ['session-else'], attachSession: async id => { calls.push(['attach', id]) } }
  services.services.workspaceRegistry = { list: () => [ws] }
  // 往保留 surface 末尾追加一个找不到对应调用的孤儿工具结果。
  const clean = carrySession({ agentPreset: undefined })
  clean.events.push({ seq: clean.events.length, time: 1, type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: result('t9', 'call_ghost') } })
  clean.surface.nodes.push(clean.seq - 1)
  const before = calls.length
  const outcome = await carryOf(commands).handler(invoke(clean))
  assert.equal(outcome.kind, 'success', outcome.text)
  const [, header] = calls[before]
  assert.equal('agentPreset' in header, false)
  assert.ok(outcome.text.includes('丢弃 1 条不完整片段'), outcome.text)
  assert.ok(outcome.text.includes('保留 2 条消息'))
}

// 失败路径：create 抛错、dispose 抛错、attach 抛错都要如实报 error
{
  const createFail = fakeServices({ createError: new Error('disk full') })
  const { ctx, commands } = fakeCtx(createFail.services)
  apply(ctx, {})
  const r1 = await carryOf(commands).handler(invoke(carrySession()))
  assert.equal(r1.kind, 'error')
  assert.ok(r1.text.includes('延续重组失败') && r1.text.includes('disk full'))
  assert.equal(createFail.calls.some(c => c[0] === 'attach'), false, '创建失败不得挂载')

  const disposeFail = fakeServices({ disposeError: new Error('flush failed') })
  const { ctx: c2, commands: cm2 } = fakeCtx(disposeFail.services)
  apply(c2, {})
  const r2 = await carryOf(cm2).handler(invoke(carrySession()))
  assert.equal(r2.kind, 'error')
  assert.ok(r2.text.includes('清理临时 Agent 失败'))

  const attachFail = fakeServices({ attachError: new Error('cwd differs') })
  const { ctx: c3, commands: cm3 } = fakeCtx(attachFail.services)
  apply(c3, {})
  const r3 = await carryOf(cm3).handler(invoke(carrySession()))
  assert.equal(r3.kind, 'error')
  assert.ok(r3.text.includes('已创建') && r3.text.includes('未能加入工作区侧边栏'))
  assert.ok(r3.text.includes(attachFail.calls[0][1].id), '失败文本带出新会话 id')
}

// ══════════════════════════════════════════════════════════════════
// 截止位置：parseCarryArgs
// ══════════════════════════════════════════════════════════════════
{
  assert.equal(typeof CARRY_USAGE, 'string')
  assert.ok(CARRY_USAGE.includes('用法：/carry [--to <seq>]'))
  assert.deepEqual(parseCarryArgs(''), { cutoffSeq: undefined })
  assert.deepEqual(parseCarryArgs('   '), { cutoffSeq: undefined })
  assert.deepEqual(parseCarryArgs(undefined), { cutoffSeq: undefined })
  assert.deepEqual(parseCarryArgs(null), { cutoffSeq: undefined })
  assert.deepEqual(parseCarryArgs('--to 42'), { cutoffSeq: 42 })
  assert.deepEqual(parseCarryArgs('  --to   0  '), { cutoffSeq: 0 })
  for (const bad of ['--to', '--to x', '--to -1', '--to 1.5', '--to 1 2', '--to 1 --to 2',
    '--upto 1', '--to 9007199254740993', '1', '--to 42 extra']) {
    const parsed = parseCarryArgs(bad)
    assert.equal('error' in parsed, true, `应拒绝参数写法: ${bad}`)
    assert.equal(parsed.error, CARRY_USAGE)
  }
}

// ══════════════════════════════════════════════════════════════════
// 截止位置：buildCarrySeed 的 cutoffSeq（保留到该节点为止，含它）
// ══════════════════════════════════════════════════════════════════

/** 两个完整回合（用户→助手），用于截止位置测试。 */
function cutoffSource() {
  return log([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: userText('u1') },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: asst('a1', [{ type: 'text', text: '答一' }]), stream: [] } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', surfaceOp: 'append', data: { ...userText('u2'), content: [{ type: 'text', text: '第二回合' }] } },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 2, step: 1, message: asst('a2', [{ type: 'text', text: '答二' }]), stream: [] } },
  ])
}

{
  const events = cutoffSource()
  const nodes = events.filter(e => e.surfaceOp !== undefined).map(e => e.seq)
  assert.deepEqual(nodes, [1, 2, 4, 5])

  // 截止在第一个回合的回答（含）：只带该回答及之前的对话。
  const cut1 = buildCarrySeed({ nodes, events, cutoffSeq: 2, ...ids() })
  assert.equal(cut1.turns, 1)
  assert.equal(cut1.kept, 2)
  assert.deepEqual(cut1.events.filter(e => e.type === 'user/message').map(e => e.data.content[0].text), ['你好'])
  assert.deepEqual(cut1.events.filter(e => e.type === 'assistant/message').map(e => e.data.message.content[0].text), ['答一'])

  // 截止在第二回合的用户消息上：此前对话全带，但第二个回答不在。
  const cut2 = buildCarrySeed({ nodes, events, cutoffSeq: 4, ...ids() })
  assert.equal(cut2.turns, 2)
  assert.equal(cut2.kept, 3)
  assert.deepEqual(cut2.events.filter(e => e.type === 'user/message').map(e => e.data.content[0].text), ['你好', '第二回合'])
  assert.deepEqual(cut2.events.filter(e => e.type === 'assistant/message').map(e => e.data.message.content[0].text), ['答一'])

  // 截止在最后一个回答（含）= 与不带 cutoff 的节点范围一致。
  const cut3 = buildCarrySeed({ nodes, events, cutoffSeq: 5, ...ids() })
  assert.equal(cut3.turns, 2)
  assert.equal(cut3.kept, 4)
  assert.deepEqual(cut3.events.filter(e => e.type === 'assistant/message').map(e => e.data.message.content[0].text), ['答一', '答二'])

  // 截止在 turn/start（不是 surface 节点）：报「不在当前可见上下文」；非法类型报无效。
  assert.throws(() => buildCarrySeed({ nodes, events, cutoffSeq: 3, ...ids() }), error => error instanceof CarrySeedError && error.message.includes('不在当前可见上下文'))
  assert.throws(() => buildCarrySeed({ nodes, events, cutoffSeq: 99, ...ids() }), error => error instanceof CarrySeedError && error.message.includes('seq 99'))
  assert.throws(() => buildCarrySeed({ nodes, events, cutoffSeq: -1, ...ids() }), error => error instanceof CarrySeedError && error.message.includes('无效'))
  assert.throws(() => buildCarrySeed({ nodes, events, cutoffSeq: 1.5, ...ids() }), CarrySeedError)
  // 无 cutoff 仍是原来的全量（回归）
  assert.equal(buildCarrySeed({ nodes, events, ...ids() }).kept, 4)
  assert.throws(() => buildCarrySeed({ nodes, events, cutoffSeq: 0, ...ids() }), CarrySeedError)
}

// 截止切在工具调用中间：尽量保，无效调用块丢弃并计数（不产生孤儿结果）
{
  const events = log([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: userText('u1') },                                       // 1
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: asst('a1', [{ type: 'text', text: '先答' }, call('call_cut')]), stream: [] } }, // 2
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'call_cut', name: 'run_code', arguments: '{}' } },
    { type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: result('t1', 'call_cut') } }, // 4
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 2, message: asst('a2', [{ type: 'text', text: '答二' }]), stream: [] } }, // 5
  ])
  const nodes = [1, 2, 4, 5]
  const full = buildCarrySeed({ nodes, events, ...ids() })
  assert.equal(full.kept, 4, '不带 cutoff 时调用配对成功，留下 4 条')
  assert.equal(full.dropped, 0)

  const cut = buildCarrySeed({ nodes, events, cutoffSeq: 2, ...ids() })
  assert.equal(cut.kept, 2, '用户消息 + 截断后的助手消息（仅文本）')
  assert.equal(cut.dropped, 1, '跨过截止点的 tool-call 块被丢弃并计数')
  assert.equal(cut.events.some(e => e.type === 'tool/call' || e.type === 'tool/result'), false)
  const asstOut = cut.events.find(e => e.type === 'assistant/message')
  assert.deepEqual(asstOut.data.message.content.map(b => b.type), ['text'])
  assert.equal(asstOut.data.message.content[0].text, '先答')
  assert.equal(cut.turns, 1)
}

// ══════════════════════════════════════════════════════════════════
// runCarry 的 cutoff：--to <seq> 传进 builder、成功文本、拒绝路径
// ══════════════════════════════════════════════════════════════════
{
  const { calls, services } = fakeServices()
  const { ctx, commands } = fakeCtx(services)
  apply(ctx, {})
  // carrySession 的事件：0 system, 1 turn/start, 2 step/start, 3 user, 4 assistant, 5 step/end, 6 turn/end, 7 title
  // surface nodes = [0,3,4]。--to 3 只保留到 user 消息，assistant 不带。
  const before = calls.length
  const r = await carryOf(commands).handler(invoke(carrySession(), '--to 3'))
  assert.equal(r.kind, 'success', r.text)
  const create = calls.slice(before).find(c => c[0] === 'create')
  assert.ok(create !== undefined, '应当创建了新会话')
  const seed = create[2].seed
  assert.equal(seed.some(e => e.type === 'assistant/message'), false, '截止在 user 消息时，之后的助手回答不带')
  assert.equal(seed.filter(e => e.type === 'user/message').length, 1)
  assert.ok(seed.some(e => e.type === 'user/message' && e.data.content[0].text === '你好'))
  assert.ok(r.text.includes('截止于 seq 3'), r.text)
  assert.ok(r.text.includes('保留 1 条消息'), r.text)
  assert.ok(r.text.includes('1 个回合'), r.text)

  // --to 4 = 最后一条回答：与无参数的全部保留段结果一致
  const first = await carryOf(commands).handler(invoke(carrySession(), ''))
  const cutAt4 = await carryOf(commands).handler(invoke(carrySession(), '--to 4'))
  assert.equal(first.kind, 'success')
  assert.equal(cutAt4.kind, 'success')
  assert.equal(cutAt4.text.includes('截止于 seq 4'), true)
  assert.equal(first.text.includes('截止于'), false, '无 cutoff 的旧文本不变')
  const creates = calls.filter(c => c[0] === 'create')
  const fullSeed = creates.at(-2)[2].seed
  const cutSeed = creates.at(-1)[2].seed
  assert.equal(cutSeed.filter(e => e.type === 'assistant/message').length, fullSeed.filter(e => e.type === 'assistant/message').length)
  assert.equal(cutSeed.filter(e => e.type === 'user/message').length, fullSeed.filter(e => e.type === 'user/message').length)
}

// --to 语法错误 / 不在当前 surface：不创建会话，错误可见
{
  const { calls, services } = fakeServices()
  const { ctx, commands } = fakeCtx(services)
  apply(ctx, {})
  const before = calls.length
  for (const bad of ['--to', '--to x', '--to -1', '--to 1.5', '--to 3 --to 4']) {
    const r = await carryOf(commands).handler(invoke(carrySession(), bad))
    assert.equal(r.kind, 'error', bad)
    assert.ok(r.text.includes('用法：/carry'), bad)
  }
  // seq 1 是 turn/start，不是 surface 节点
  const r1 = await carryOf(commands).handler(invoke(carrySession(), '--to 1'))
  assert.equal(r1.kind, 'error')
  assert.ok(r1.text.includes('不在当前可见上下文'))
  const r2 = await carryOf(commands).handler(invoke(carrySession(), '--to 99'))
  assert.equal(r2.kind, 'error')
  assert.ok(r2.text.includes('不在当前可见上下文'))
  assert.equal(calls.length, before, '错误路径不 touch 服务，不创建会话')
}

console.log('carry.test.mjs: OK')
