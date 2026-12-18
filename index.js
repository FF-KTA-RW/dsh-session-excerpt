/**
 * 会话截断 — Host 半侧。
 *
 * 提供 `/excerpt` 指令与 `session_excerpt_recall` 工具：
 * - `/excerpt` 把模型可见上下文截断到指定位置，历史记录完整保留；
 * - 找回工具支持状态清单、关键词检索、时间筛选与以某条为中心的前后展开。
 *
 * 可选的 schemastery 与 tokenMeter 都按「解析不到则降级」处理，
 * 因此本文件在 DSH 之外（例如纯 Node 跑单测）也能被加载。
 */

import { randomUUID } from 'node:crypto'
import { buildCarrySeed, carryTitle, parseCarryArgs } from './carry.js'
import {
  EXCERPT_USAGE,
  parseExcerptArgs,
  selectTruncateRange,
} from './range.js'
import {
  FLOOR_RECORD_TYPE,
  anchorIndexOf,
  describeFloor,
  findInstructionSpan,
  isInstructionNode,
  latestFloor,
  resolveFloorIndex,
  writeFloorRecord,
} from './floor.js'
import { instructionDeltas, mergeInstructionMessages } from './merge.js'
import { diffLines, maxLinesExceeded, renderInstructionUpdate } from './diff.js'
import {
  describeError,
  findOpenTurn,
  isCompactionLocked,
  isTruncateCheckpointEvent,
  rewriteSurfaceNode,
  truncateSession,
} from './truncate.js'
import {
  DEFAULT_LIMIT,
  DEFAULT_MESSAGE_CHARS,
  MAX_LIMIT,
  buildRecallResponse,
  listTruncations,
} from './recall.js'

/** Cordis 插件名。 */
export const name = 'session-excerpt'

/** 只需要命令注册表；tools 缺失时只跳过找回工具。 */
export const inject = ['commands']

/** `/excerpt` 的描述文案，按语言取。 */
const EXCERPT_DESCRIPTIONS = {
  zh: '在不删除会话历史记录的情况下，截断较旧的对话上下文',
  en: 'Truncate older conversation context without deleting session history',
}

/** `/carry` 的描述文案，按语言取。 */
const CARRY_DESCRIPTIONS = {
  zh: '延续重组：把当前保留的上下文复制为新会话',
  en: 'Carry: copy the retained context into a new session',
}

/** schemastery 是可选依赖：解析不到时不导出 Config，插件仍可运行。 */
let z
try {
  z = (await import('@deepseek-ai/schemastery')).default
} catch {
  z = undefined
}

/** 配置形状；schemastery 不可用时省略。 */
export const Config = z === undefined || typeof z.object !== 'function'
  ? undefined
  : z.object({
      recallLimit: z.number().step(1).min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
      recallMaxChars: z.number().step(1).min(200).max(20000).default(DEFAULT_MESSAGE_CHARS),
      descriptionLanguage: z.union(['auto', 'zh', 'en']).default('auto'),
    })

/**
 * 决定 `/excerpt` 描述用哪种语言。
 *
 * DSH 的界面语言偏好存在原生壳的 IPC 桥里，宿主侧服务拿不到；
 * 因此 `auto` 退而读取宿主进程自身的区域设置（`Intl`），
 * 需要精确控制时用配置项显式指定 zh / en。
 * @param {Record<string, unknown>} config 已解析配置
 * @returns {'zh' | 'en'} 目标语言
 */
export function resolveDescriptionLanguage(config) {
  const requested = config?.descriptionLanguage
  if (requested === 'zh' || requested === 'en') return requested
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale
    if (typeof locale === 'string' && locale.toLowerCase().startsWith('zh')) return 'zh'
  } catch {
    // 取不到区域设置时用英文。
  }
  return 'en'
}

/** 读配置并归一化，缺项走默认值。 */
function resolveConfig(rawConfig) {
  const config = rawConfig !== null && typeof rawConfig === 'object' ? rawConfig : {}
  const limit = Number.isSafeInteger(config.recallLimit) && config.recallLimit > 0
    ? Math.min(config.recallLimit, MAX_LIMIT)
    : DEFAULT_LIMIT
  const maxChars = Number.isSafeInteger(config.recallMaxChars) && config.recallMaxChars >= 200
    ? config.recallMaxChars
    : DEFAULT_MESSAGE_CHARS
  return { limit, maxChars, config }
}

/** 找回工具给模型的说明，要点是多轮批量调用与各类检索能力。 */
const RECALL_TOOL_DESCRIPTION = [
  'Read back conversation that /excerpt removed from the model context, or search this session\'s earlier messages.',
  'The full transcript stays on local disk; nothing is sent unless you call this tool.',
  '',
  'Call it with no arguments to learn how many truncations happened and when.',
  'Use `query` to search: `*` is a wildcard, space-separated words must all appear, and `|` means OR',
  '(so "blue green", "deploy|release", "conf*" behave like SQL LIKE with AND / OR).',
  'Narrow by time with `from`/`to` (absolute like 2026-11-30 20:00, or relative like 30m, 2h, 3d).',
  'Set `scope: "all"` to also search history that is still in context.',
  'Every result is tagged `#seq`; pass that number as `cursor` to read `before`/`after` messages around it',
  '(max 100 each). `cursor` is its own mode: it cannot be combined with query/from/to, and limit/offset do not apply.',
  'Invalid arguments are rejected with an explanation instead of being silently ignored.',
  '',
  'When you need several separate windows, call this tool several times in the same turn',
  '(it is concurrency-safe) instead of one narrow call followed by long commentary.',
].join('\n')

/**
 * 按 seq 顺序取回整份会话日志。
 * @param {{ seq: number, eventAt: (seq: number) => unknown }} session 会话
 * @returns {any[]} 事件数组，下标即 seq
 */
function collectEvents(session) {
  const total = typeof session.seq === 'number' ? session.seq : 0
  const events = new Array(total)
  for (let seq = 0; seq < total; seq += 1) events[seq] = session.eventAt(seq)
  return events
}

/**
 * 估算被截断内容的 token 数。
 *
 * 优先用宿主的 tokenMeter（与压缩使用同一套估算，读数一致）；
 * 不可用时退回「字符数 / 4」的粗估，只用于展示。
 * @param {object} ctx Cordis 上下文
 * @param {object} session 会话
 * @param {readonly number[]} shadowedSeqs 被截断节点
 * @returns {number} 非负整数估值
 */
function estimateTokens(ctx, session, shadowedSeqs) {
  try {
    const meter = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : undefined
    if (meter !== undefined && typeof meter.measure === 'function') {
      const measurement = meter.measure(session)
      const bySeq = new Map()
      for (const node of measurement?.nodes ?? []) bySeq.set(node.seq, node)
      let total = 0
      let complete = true
      for (const seq of shadowedSeqs) {
        const node = bySeq.get(seq)
        if (node === undefined) {
          complete = false
          break
        }
        total += Number.isFinite(node.heuristicTokens) ? node.heuristicTokens : Math.max(0, node.tokens ?? 0)
      }
      if (complete && total >= 0) return Math.round(total)
    }
  } catch {
    // 降级到粗估。
  }
  let chars = 0
  for (const seq of shadowedSeqs) {
    try {
      chars += JSON.stringify(session.eventAt(seq)?.data ?? '').length
    } catch {
      // 单个事件不可序列化时忽略它。
    }
  }
  return Math.max(0, Math.ceil(chars / 4))
}

/**
 * 宿主记录 API（`@deepseek-ai/dsh-session-store`，旧版在 `@deepseek-ai/dsh-session`）。
 *
 * 官方包，但插件必须在纯 Node 下也能加载，因此一律动态 import；测试与嵌入方
 * 可以通过 {@link configureSessionRecords} 预先注入，正常运行时由 {@link apply} 解析。
 * @type {{ appendPluginRecord: Function, pluginRecordOf: Function } | undefined}
 */
let sessionRecords

/**
 * 注入宿主记录 API。
 * @param {{ appendPluginRecord: Function, pluginRecordOf: Function } | undefined} api 宿主 API
 */
export function configureSessionRecords(api) {
  sessionRecords = api
}

/**
 * 从已加载的模块里取记录 API。
 *
 * `appendPluginRecord` / `pluginRecordOf` 在 0.2.3-alpha.3 迁到了
 * `@deepseek-ai/dsh-session-store`；0.2.2 仍在 `@deepseek-ai/dsh-session`。
 * 形状不对返回 undefined，由调用方决定回退。
 * @param {unknown} mod 模块命名空间
 * @returns {{ appendPluginRecord: Function, pluginRecordOf: Function } | undefined}
 */
export function sessionRecordsFrom(mod) {
  const candidate = /** @type {Record<string, unknown> | null | undefined} */ (mod)
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') return undefined
  if (typeof candidate.appendPluginRecord !== 'function' || typeof candidate.pluginRecordOf !== 'function') return undefined
  return {
    appendPluginRecord: candidate.appendPluginRecord,
    pluginRecordOf: candidate.pluginRecordOf,
  }
}

/** 记录 API 的候选包：新归属包优先，旧包回退。 */
const SESSION_RECORDS_PACKAGES = ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']

/**
 * 按候选顺序解析宿主记录 API；都不可用时返回 undefined。
 * @returns {Promise<{ appendPluginRecord: Function, pluginRecordOf: Function } | undefined>}
 */
async function loadSessionRecords() {
  for (const candidate of SESSION_RECORDS_PACKAGES) {
    try {
      const api = sessionRecordsFrom(await import(candidate))
      if (api !== undefined) return api
    } catch {
      // 包不存在时继续试下一个
    }
  }
  return undefined
}

/**
 * 判断一个事件是否本插件的上限记录。
 * @param {any} event 会话事件
 * @returns {{ type: string, data: unknown } | undefined} 记录，非本插件记录时为 undefined
 */
function readFloorRecord(event) {
  if (sessionRecords === undefined) return undefined
  try {
    const record = sessionRecords.pluginRecordOf(event)
    if (record === undefined || record.type !== FLOOR_RECORD_TYPE) return undefined
    return { type: record.type, data: record.data }
  } catch {
    return undefined
  }
}

/**
 * 执行一次 `/excerpt`。
 * @param {object} ctx Cordis 上下文
 * @param {{ agent: object, rawInput: string, commandId: string }} invocation 命令调用
 * @returns {Promise<{ kind: 'success'|'error', text: string, sourceEventSeq?: number }>}
 */
async function runExcerpt(ctx, invocation) {
  const parsed = parseExcerptArgs(invocation.rawInput)
  if ('error' in parsed) return { kind: 'error', text: parsed.error }

  const session = invocation.agent?.session
  if (session === undefined) return { kind: 'error', text: '找不到当前会话。' }

  const nodes = session.surface.nodes
  const eventAt = seq => session.eventAt(seq)
  const current = latestFloor(collectEvents(session), readFloorRecord)

  // ── 设置类操作：先校验、再写记录 ─────────────────────────────────
  // 设置只写一条日志记录，不碰 surface，所以不受「回合进行中」限制；
  // 但锚点必须当场校验，否则用户要等到截断时才知道这一步本来就不可能。
  const isSetting = parsed.floor !== undefined || parsed.anchor !== undefined || parsed.keepPrompt !== undefined
  if (isSetting) {
    const next = { ...current }
    if (parsed.floor !== undefined) {
      next.keepPrompt = parsed.floor.keepPrompt
      next.at = parsed.floor.at
      next.turn = undefined
    }
    if (parsed.keepPrompt !== undefined) next.keepPrompt = parsed.keepPrompt
    if (parsed.anchor !== undefined) {
      if (parsed.anchor === null) {
        next.at = undefined
        next.turn = undefined
      } else {
        const anchored = anchorIndexOf({ floor: { at: parsed.anchor }, nodes, eventAt })
        if ('error' in anchored) return { kind: 'error', text: anchored.error }
        next.at = parsed.anchor
        next.turn = turnOfSeq(session, parsed.anchor)
      }
    }
    try {
      writeFloorRecord(session, { keepPrompt: next.keepPrompt, at: next.at, turn: next.turn }, sessionRecords)
    } catch (error) {
      return { kind: 'error', text: describeError(error) }
    }
    if (parsed.uptoSeq === undefined) {
      return { kind: 'success', text: `已设置截断上限：${describeFloor(next)}。` }
    }
  }

  // ── 截断 ────────────────────────────────────────────────────────
  if (findOpenTurn(session) !== null) {
    return { kind: 'error', text: '当前回合仍在进行，请等它结束后再截断。' }
  }
  if (isCompactionLocked(session)) {
    return { kind: 'error', text: '已有压缩正在进行，请稍后再试。' }
  }

  // 设置与截断可以同一次调用完成，所以重新读一次上限。
  const floor = isSetting ? latestFloor(collectEvents(session), readFloorRecord) : current
  const resolved = resolveFloorIndex({ floor, nodes, eventAt })
  if ('error' in resolved) return { kind: 'error', text: resolved.error }

  /** 结果里附加的说明。 */
  let mergeNote = ''
  /** 检查点之后要追加的指令更新（有锚点时才会用到）。 */
  let trailingInstruction
  let floorIndex = resolved.index

  if (floor.at === undefined && floor.keepPrompt !== false) {
    // 无锚点：只留系统提示词，用户提示词作为**一条最新的**消息接在检查点之后。
    //
    // 起点不能停在指令位置：指令注入发生在回合的 pre-step，首条用户消息已经写入日志，
    // 所以指令节点排在它之后。停在指令处会把首条用户消息一起留下（实测会话 5d36290b：
    // 截断区间是 12..68，seq 10 的首条消息被保留）。
    floorIndex = systemIndexOf(nodes, eventAt)
    const span = findInstructionSpan(nodes, eventAt)
    if (span !== null) {
      const entries = []
      for (let i = span.first; i <= span.last; i += 1) {
        const seq = nodes[i]
        const event = eventAt(seq)
        if (!isInstructionNode(event)) continue
        entries.push({ seq, message: event?.data })
      }
      const merged = mergeInstructionMessages(entries)
      const latest = entries.at(-1)
      const carried = merged !== null
        ? { text: merged.text, changes: merged.changes }
        : {
            text: contentText(latest?.message),
            changes: Array.isArray(latest?.message?.source?.changes) ? latest.message.source.changes : [],
          }
      if (carried.text !== '' && carried.changes.length > 0) {
        trailingInstruction = carried
        mergeNote = merged !== null
          ? `（已合并 ${entries.length} 份工作区指令）`
          : '（保留了最新的工作区指令）'
      } else {
        mergeNote = '（工作区指令未能保留，本轮上下文不含用户提示词）'
      }
    }
  } else if (floor.at !== undefined && floor.keepPrompt !== false) {
    // 有锚点：头部一动不动（保住 [0..锚点] 的前缀缓存），
    // 只把「最新指令相对基线」的差异挂到检查点之后。
    const span = findInstructionSpan(nodes, eventAt)
    if (span !== null && span.last > floorIndex) {
      const entries = []
      for (let i = span.first; i <= span.last; i += 1) {
        const seq = nodes[i]
        const event = eventAt(seq)
        if (!isInstructionNode(event)) continue
        entries.push({ seq, message: event?.data })
      }
      const deltas = instructionDeltas(entries)
      if (deltas !== null) {
        const changed = deltas.filter(delta => delta.baseline !== delta.latest && delta.changes.length > 0)
        if (changed.length > 0) {
          const sections = changed.map(delta => ({
            path: delta.path,
            diff: maxLinesExceeded(delta.latest) ? null : diffLines(delta.baseline, delta.latest),
            fallbackText: delta.latest,
          }))
          // 每个文件只保留**最新**一次变更记录：带错 digest 会让宿主认为可见状态过期，
          // 下一轮再注入一份全文，追加的意义就没了。
          const changes = []
          for (const delta of changed) {
            for (const change of delta.changes) {
              const index = changes.findIndex(existing => existing.path === change.path)
              if (index === -1) changes.push(change)
              else changes[index] = change
            }
          }
          trailingInstruction = { text: renderInstructionUpdate(sections), changes }
          mergeNote = `（已携带 ${changed.length} 个文件的提示词差异）`
        }
      }
    }
  }

  let range
  try {
    range = selectTruncateRange({ nodes, eventAt, uptoSeq: parsed.uptoSeq, floorIndex })
  } catch (error) {
    return { kind: 'error', text: `无法计算截断区间：${describeError(error)}` }
  }
  if (range === null) {
    return {
      kind: 'error',
      text: '没有可截断的内容：区间为空，或端点无法落在不拆散工具调用的安全切点上。',
    }
  }
  // 已经截断到只剩上一个检查点：再截一次只会覆盖旧标记，不产生任何节省。
  if (range.shadowedSeqs.length === 1
    && isTruncateCheckpointEvent(session.eventAt(range.shadowedSeqs[0]))) {
    return { kind: 'error', text: '当前上下文已经截断到最新位置，没有更多可截断的内容。' }
  }

  try {
    const shadowedTokenCount = estimateTokens(ctx, session, range.shadowedSeqs)
    const result = truncateSession({
      session,
      range,
      shadowedTokenCount,
      sourceCommandId: invocation.commandId,
      trailingInstruction,
    })
    return {
      kind: 'success',
      text: `已从上下文截断 ${result.shadowedSeqs.length} 条内容（约 ${result.shadowedTokenCount} tokens）${mergeNote}，`
        + '完整历史仍保留在本地。',
      sourceEventSeq: result.summarySeq,
    }
  } catch (error) {
    return { kind: 'error', text: `截断失败：${describeError(error)}` }
  }
}

/**
 * 取日志里最后一次设置的会话标题。
 * @param {readonly any[]} events 会话事件（下标即 seq）
 * @returns {string | undefined} 标题
 */
function latestSessionTitle(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim() !== '') {
      return event.data.title
    }
  }
  return undefined
}

/**
 * 执行一次 `/carry`（延续重组）：把当前保留的上下文复制到一个新会话并挂进当前工作区。
 *
 * 不修改源会话。新会话的创建顺序与 dsh-deepseek-chat-import 的 writeSession 相同
 * （sessionData.create → agents.createFromData(mode:'create') → dispose → workspace.attachSession）。
 * @param {object} ctx Cordis 上下文
 * @param {{ agent: object, rawInput?: string }} invocation 命令调用
 * @returns {Promise<{ kind: 'success'|'error', text: string }>} 结果
 */
async function runCarry(ctx, invocation) {
  const session = invocation?.agent?.session
  if (session === undefined) return { kind: 'error', text: '找不到当前会话。' }
  const parsed = parseCarryArgs(invocation.rawInput)
  if ('error' in parsed) return { kind: 'error', text: parsed.error }
  if (findOpenTurn(session) !== null) {
    return { kind: 'error', text: '当前回合仍在进行，请等它结束后再延续重组。' }
  }
  if (isCompactionLocked(session)) {
    return { kind: 'error', text: '已有压缩正在进行，请稍后再试。' }
  }

  const header = session.header
  if (header === undefined || header === null || typeof header.cwd !== 'string') {
    return { kind: 'error', text: '当前会话缺少 header/cwd，无法创建新会话。' }
  }

  const events = collectEvents(session)
  let built
  try {
    built = buildCarrySeed({
      nodes: session.surface.nodes,
      events,
      sourceSessionId: header.id,
      title: carryTitle(latestSessionTitle(events)),
      cutoffSeq: parsed.cutoffSeq,
    })
  } catch (error) {
    return { kind: 'error', text: describeError(error) }
  }

  const get = name => (typeof ctx.get === 'function' ? ctx.get(name) : undefined)
  const sessionData = get('sessionData')
  const agents = get('agents')
  const workspaceRegistry = get('workspaceRegistry')
  if (typeof sessionData?.create !== 'function'
    || typeof agents?.createFromData !== 'function'
    || typeof workspaceRegistry?.list !== 'function') {
    return { kind: 'error', text: '当前 DSH 版本不支持延续重组：缺少 sessionData / agents / workspaceRegistry 服务。' }
  }

  const workspaces = workspaceRegistry.list()
  const sourceWorkspace = workspaces.find(ws => Array.isArray(ws.sessionIds) && ws.sessionIds.includes(header.id))
    ?? workspaces.find(ws => ws.path === header.cwd)
  if (sourceWorkspace === undefined || typeof sourceWorkspace.attachSession !== 'function') {
    return { kind: 'error', text: '找不到当前会话所属的工作区，无法把新会话加入侧边栏。' }
  }

  const newId = `session-${randomUUID()}`
  const newHeader = {
    version: header.version,
    id: newId,
    createdAt: Date.now(),
    cwd: header.cwd,
    isSeeded: false,
  }
  if (typeof header.agentPreset === 'string') newHeader.agentPreset = header.agentPreset

  let handle
  try {
    const data = await sessionData.create(newHeader, { seed: built.events })
    handle = await agents.createFromData(data, { mode: 'create' })
  } catch (error) {
    return { kind: 'error', text: `延续重组失败：${describeError(error)}` }
  }
  try {
    await handle.dispose()
  } catch (error) {
    return { kind: 'error', text: `新会话 ${newId} 已写入，但清理临时 Agent 失败：${describeError(error)}` }
  }
  try {
    await sourceWorkspace.attachSession(newId)
  } catch (error) {
    return { kind: 'error', text: `新会话 ${newId} 已创建，但未能加入工作区侧边栏：${describeError(error)}` }
  }

  let text = `已延续重组为新会话 ${newId}（保留 ${built.kept} 条消息，${built.turns} 个回合`
  if (parsed.cutoffSeq !== undefined) text += `，截止于 seq ${parsed.cutoffSeq}`
  if (built.dropped > 0) text += `，丢弃 ${built.dropped} 条不完整片段`
  text += '）。'
  return { kind: 'success', text }
}

/**
 * 取系统提示词在 surface 上的下标。
 * @param {readonly number[]} nodes surface 节点 seq
 * @param {(seq: number) => ({ type?: string } | undefined)} eventAt 按 seq 读事件
 * @returns {number} 下标；找不到时为 0
 */
function systemIndexOf(nodes, eventAt) {
  for (let i = 0; i < nodes.length; i += 1) {
    if (eventAt(nodes[i])?.type === 'system/message') return i
  }
  return 0
}

/**
 * 取消息的纯文本。
 * @param {any} message 消息
 * @returns {string} 文本
 */
function contentText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('')
}

/**
 * 找某条消息所属的轮次。
 * @param {{ eventAt: (seq: number) => ({ type?: string, data?: any } | undefined) }} session 会话
 * @param {number} seq 事件 seq
 * @returns {number | undefined} 轮次编号
 */
function turnOfSeq(session, seq) {
  let turn
  for (let i = 0; i <= seq; i += 1) {
    const event = session.eventAt(i)
    if (event?.type === 'turn/start') turn = event.data?.turn
  }
  return typeof turn === 'number' ? turn : undefined
}

function runRecall(session, args, resolved) {
  const events = collectEvents(session)
  const truncations = listTruncations(events)
  const derived = new Map()
  const deriveMessage = (event) => {
    if (derived.has(event.seq)) return derived.get(event.seq)
    let message = null
    try {
      message = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : null
    } catch {
      message = null
    }
    derived.set(event.seq, message)
    return message
  }

  const response = buildRecallResponse({
    events,
    surfaceSeqs: new Set(session.surface.nodes),
    truncations,
    deriveMessage,
    args,
    limits: { limit: resolved.limit, maxChars: resolved.maxChars },
    now: Date.now(),
  })
  return response.text
}

/**
 * 插件入口。
 * @param {object} ctx Cordis 上下文
 * @param {object} rawConfig 插件配置
 */
export function apply(ctx, rawConfig) {
  const resolved = resolveConfig(rawConfig)
  const language = resolveDescriptionLanguage(rawConfig)

  // 宿主记录 API 异步解析一次：解析不到时上限仍读默认值，只有「设置上限」会显式失败。
  // 测试或嵌入方已通过 configureSessionRecords 注入时不再覆盖。
  if (sessionRecords === undefined) {
    void loadSessionRecords().then((api) => {
      if (api !== undefined && sessionRecords === undefined) sessionRecords = api
    })
  }

  ctx.commands.register({
    definitionId: 'dsh-session-excerpt/excerpt',
    name: 'excerpt',
    description: EXCERPT_DESCRIPTIONS[language],
    input: { hint: '--upto <seq>（省略则截断全部）' },
    handler: invocation => runExcerpt(ctx, invocation),
  })

  ctx.commands.register({
    definitionId: 'dsh-session-excerpt/carry',
    name: 'carry',
    description: CARRY_DESCRIPTIONS[language],
    input: { hint: '--to <seq>（省略则复制当前全部保留段）' },
    handler: invocation => runCarry(ctx, invocation),
  })

  const registerRecallTool = (targetCtx) => {
    const tools = targetCtx?.tools !== undefined && typeof targetCtx.tools.register === 'function'
      ? targetCtx.tools
      : (typeof targetCtx?.get === 'function' ? targetCtx.get('tools') : undefined)
    if (tools === undefined || typeof tools.register !== 'function') return
    tools.register({
    name: 'session_excerpt_recall',
    description: RECALL_TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keyword expression. `*` is a wildcard; space-separated words must all appear (AND); '
            + '`|` separates alternatives (OR). Example: "blue green", "deploy|release", "conf*".',
        },
        from: {
          type: 'string',
          description: 'Earliest message time. Relative (30m, 2h, 3d), absolute (2026-11-30 20:00), '
            + 'or a local date period: 2026-11-30 / 2026-11 / 2026 (start of that period).',
        },
        to: {
          type: 'string',
          description: 'Latest message time. Same forms as `from`; a bare date period means the whole '
            + 'period (2026-11 covers the entire month).',
        },
        scope: {
          type: 'string',
          enum: ['truncated', 'all'],
          description: 'truncated (default) searches only content removed from the model context; '
            + 'all also searches messages still in context.',
        },
        cursor: {
          type: 'string',
          description: 'A result\'s #seq number. Returns that message plus `before`/`after` neighbours. '
            + 'Cannot be combined with query/from/to — use one mode per call.',
        },
        before: {
          type: 'integer',
          description: `How many messages before \`cursor\` to return (default 8, max ${MAX_LIMIT}).`,
        },
        after: {
          type: 'integer',
          description: `How many messages after \`cursor\` to return (default 8, max ${MAX_LIMIT}).`,
        },
        offset: {
          type: 'integer',
          description: 'Skip this many matches (default 0), for paging large result sets.',
        },
        limit: {
          type: 'integer',
          description: `Maximum matches to return (default ${resolved.limit}, max ${MAX_LIMIT}, must be > 0).`,
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const agent = exec?.agent
      if (agent?.session === undefined) return '找不到发起调用的会话，无法查回。'
      return runRecall(agent.session, args ?? {}, resolved)
    },
    })
  }

  if (typeof ctx.inject === 'function') {
    // 0.3.0 实测：tools 服务可能晚于本插件 apply 才就绪。此时 ctx.get('tools') 取到 undefined
    // 直接 return，工具从此再不会注册（0.3.0 上请求头里就没有 session_excerpt_recall）。
    // 用 inject 等它就绪，服务变动时 Cordis 会自动重跑回调。
    ctx.inject(['tools'], (toolCtx) => { registerRecallTool(toolCtx) })
  } else {
    // 测试夹具没有 ctx.inject：同步取一次。
    registerRecallTool(ctx)
  }
}

export { EXCERPT_USAGE, runCarry }
