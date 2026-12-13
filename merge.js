/**
 * 会话节选 — 工作区指令合并（纯函数）。
 *
 * 背景：`dsh-agent-instructions` 在文件变化时**追加一条带完整新内容的**消息，
 * 旧副本留在上下文里直到压缩。截断把起点放在用户提示词之后时，若不同时合并，
 * 保留段里会留下同一文件的多个版本。
 *
 * 合并的单位是**文件**而不是消息：一条基线消息可能同时装着用户全局链与项目链的
 * 多个文件，而更新消息只带变化的那个。因此必须按标题切段、逐段替换。
 *
 * 标题是宿主的渲染细节（`dsh-context-diff` 同样把它们写死）。任何解析异常都返回
 * null，由调用方 fail-open：不合并、保留全部副本。宁可多花 token，不给错规则。
 */

const OPEN = '<system-reminder>'
const CLOSE = '</system-reminder>'

/** 四类段落标题。顺序无关，匹配时逐行判定。 */
const HEADERS = [
  { kind: 'baseline', pattern: /^Instructions from: (.+)$/u },
  { kind: 'additional', pattern: /^Additional instructions from: (.+)$/u },
  { kind: 'update', pattern: /^Updated instructions from: (.+)$/u },
  { kind: 'removed', pattern: /^Instructions removed: (.+)$/u },
]

/**
 * 识别一行标题。
 * @param {string} line 单行文本
 * @returns {{ kind: string, path: string } | null} 命中信息
 */
function matchHeader(line) {
  for (const header of HEADERS) {
    const match = header.pattern.exec(line)
    if (match !== null) return { kind: header.kind, path: match[1].trim() }
  }
  return null
}

/**
 * 去掉段尾空行；段内其余空白原样保留（正文可能含空行与缩进）。
 * @param {string[]} lines 行数组
 * @returns {string[]} 去尾后的行数组
 */
function trimTrailingBlank(lines) {
  let end = lines.length
  while (end > 0 && lines[end - 1].trim() === '') end -= 1
  return lines.slice(0, end)
}

/**
 * 把一条工作区指令消息切成「说明段 + 若干文件段」。
 *
 * 段边界是下一个标题行或闭合标签；段内保留标题行本身，以便原样拼回。
 * 结构不符合宿主格式（缺包装、无标题）时返回 null。
 * @param {unknown} text 消息正文
 * @returns {{ prose: string[], sections: Array<{ kind: string, path: string, lines: string[] }> } | null}
 *   解析结果；不可解析时为 null
 */
export function parseInstructionMessage(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!trimmed.startsWith(OPEN) || !trimmed.endsWith(CLOSE)) return null

  const inner = trimmed.slice(OPEN.length, trimmed.length - CLOSE.length)
  const lines = inner.split('\n')

  const headerIndexes = []
  const headers = []
  for (let i = 0; i < lines.length; i += 1) {
    const header = matchHeader(lines[i].trim())
    if (header === null) continue
    headerIndexes.push(i)
    headers.push(header)
  }
  if (headerIndexes.length === 0) return null

  const prose = trimTrailingBlank(lines.slice(0, headerIndexes[0]))
  const sections = headerIndexes.map((start, position) => {
    const end = position + 1 < headerIndexes.length ? headerIndexes[position + 1] : lines.length
    return {
      kind: headers[position].kind,
      path: headers[position].path,
      lines: trimTrailingBlank(lines.slice(start, end)),
    }
  })
  return { prose, sections }
}

/**
 * 取一条消息的纯文本正文。
 * @param {{ content?: any[] } | undefined} message 消息
 * @returns {string} 拼接后的文本
 */
function messageText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.map(block => (block?.type === 'text' ? block.text : '')).join('')
}

/**
 * 把多条工作区指令消息合并成一条。
 *
 * 首条视为基线（其说明段被保留），之后的消息按文件覆盖基线中的同名段；
 * 后发现的文件追加到末尾；被移除的文件整段删除。
 *
 * 返回的 `changes` 是每个文件**最新一次**的变更记录——合并消息必须带上它，
 * 否则 `dsh-agent-instructions` 会认为可见状态过期，再注入一份。
 * @param {ReadonlyArray<{ seq: number, message: { content?: any[], source?: any } }>} entries 按 surface 顺序排列的指令消息
 * @returns {{ text: string, changes: any[] } | null} 合并结果；任一条无法解析或不足两条时返回 null
 */
export function mergeInstructionMessages(entries) {
  if (!Array.isArray(entries) || entries.length < 2) return null

  const parsedEntries = []
  for (const entry of entries) {
    const parsed = parseInstructionMessage(messageText(entry?.message))
    if (parsed === null) return null
    const changes = Array.isArray(entry?.message?.source?.changes) ? entry.message.source.changes : []
    parsedEntries.push({ parsed, changes })
  }

  const baseline = parsedEntries[0].parsed
  const order = []
  const current = new Map()
  const changesByPath = new Map()

  for (const section of baseline.sections) {
    if (!current.has(section.path)) order.push(section.path)
    current.set(section.path, section)
  }
  for (const change of parsedEntries[0].changes) {
    if (typeof change?.path === 'string') changesByPath.set(change.path, change)
  }

  for (const entry of parsedEntries.slice(1)) {
    for (const section of entry.parsed.sections) {
      if (section.kind === 'removed') {
        current.delete(section.path)
        changesByPath.delete(section.path)
        continue
      }
      if (!current.has(section.path)) order.push(section.path)
      current.set(section.path, section)
    }
    for (const change of entry.changes) {
      if (typeof change?.path !== 'string') continue
      if (change.action === 'remove') changesByPath.delete(change.path)
      else changesByPath.set(change.path, change)
    }
  }

  const parts = [OPEN, ...baseline.prose]
  for (const path of order) {
    const section = current.get(path)
    if (section === undefined) continue
    parts.push('', ...section.lines)
  }
  parts.push(CLOSE)

  return {
    text: `${parts.join('\n')}\n`,
    changes: [...changesByPath.values()],
  }
}

/** 段内的说明行：它们是消息类型带来的，不属于文件内容。 */
const INTRO_PATTERNS = [
  /^This file changed after it was loaded/u,
  /^These instructions apply to work under/u,
  /^The previously loaded instructions from this file no longer apply/u,
]

/**
 * 取一个文件段的**内容正文**（去掉标题行与说明行）。
 *
 * 差异比较必须只看内容：同一条文件在基线与更新消息里的标题和说明句不同，
 * 把它们算进差异会让每一行都“变了”。
 * @param {{ kind: string, path: string, lines: string[] }} section 文件段
 * @returns {string} 内容正文
 */
export function sectionContent(section) {
  const lines = Array.isArray(section?.lines) ? [...section.lines] : []
  // 去掉标题行
  if (lines.length > 0 && /^(Instructions from|Additional instructions from|Updated instructions from|Instructions removed):/u.test(lines[0].trim())) {
    lines.shift()
  }
  // 去掉前导空行
  while (lines.length > 0 && lines[0].trim() === '') lines.shift()
  // 去掉说明句与它后面的空行
  if (lines.length > 0 && INTRO_PATTERNS.some(pattern => pattern.test(lines[0].trim()))) {
    lines.shift()
    while (lines.length > 0 && lines[0].trim() === '') lines.shift()
  }
  // 去掉尾部空行
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop()
  return lines.join('\n')
}

/**
 * 汇总每条指令消息里各文件的内容，得出「基线版本」与「最新版本」。
 *
 * 基线 = 该文件第一次出现时的内容；最新 = 最后一次出现时的内容。
 * 供锚点之后的差异追加使用。
 * @param {ReadonlyArray<{ message: { content?: any[], source?: any } }>} entries 按 surface 顺序的指令消息
 * @returns {Array<{ path: string, baseline: string, latest: string, changes: any[] }> | null}
 */
export function instructionDeltas(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null
  const order = []
  const state = new Map()
  for (const entry of entries) {
    const text = messageText(entry?.message)
    const parsed = parseInstructionMessage(text)
    if (parsed === null) return null
    const changes = Array.isArray(entry?.message?.source?.changes) ? entry.message.source.changes : []
    for (const section of parsed.sections) {
      if (section.kind === 'removed') continue
      const content = sectionContent(section)
      const existing = state.get(section.path)
      if (existing === undefined) {
        order.push(section.path)
        state.set(section.path, { path: section.path, baseline: content, latest: content, changes: [] })
      } else {
        existing.latest = content
      }
    }
    for (const change of changes) {
      const current = typeof change?.path === 'string' ? state.get(change.path) : undefined
      if (current !== undefined && change.action !== 'remove') current.changes.push(change)
    }
  }
  return order.map(path => state.get(path))
}