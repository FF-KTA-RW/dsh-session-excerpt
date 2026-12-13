/**
 * 会话节选 — 行级 diff（纯函数，无依赖）。
 *
 * 用途只有一个：锚点之后要追加「基线 → 最新」的差异，而不是再发一遍全文。
 * 锚点之后的内容本来就在被截断的区域里，追加什么都是新 token，用 diff 更省。
 *
 * 算法是经典 LCS 动态规划，按行比较。为避免大文件把内存打爆，调用方先用
 * {@link maxLinesExceeded} 判断，超限就退回全文。
 */

/** 超过这个行数就不再算 diff（退化到全文）。 */
export const DIFF_LINE_LIMIT = 2000

/**
 * 文本的行数是否超过上限。
 * @param {unknown} text 文本
 * @param {number} limit 行数上限
 * @returns {boolean} 超限时为 true
 */
export function maxLinesExceeded(text, limit = DIFF_LINE_LIMIT) {
  if (typeof text !== 'string') return false
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') count += 1
    if (count > limit) return true
  }
  return count > limit
}

/**
 * 按行比较两段文本。
 *
 * 返回的 `lines` 是「未变 / 删除 / 新增」的顺序序列，供 {@link renderDiff} 渲染。
 * 不是字符串时返回 null，由调用方决定退回什么。
 * @param {unknown} baseline 旧文本
 * @param {unknown} next 新文本
 * @returns {{ lines: Array<{ op: ' ' | '-' | '+', text: string }>, added: number, removed: number } | null}
 */
export function diffLines(baseline, next) {
  if (typeof baseline !== 'string' || typeof next !== 'string') return null
  const split = (text) => {
    const parts = text.split('\n')
    // 去掉末尾空行造成的假差异
    if (parts.length > 0 && parts.at(-1) === '') parts.pop()
    return parts
  }
  const left = split(baseline)
  const right = split(next)

  const rows = left.length
  const cols = right.length
  const table = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1))
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      table[i][j] = left[i] === right[j]
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }

  const lines = []
  let added = 0
  let removed = 0
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (left[i] === right[j]) {
      lines.push({ op: ' ', text: left[i] })
      i += 1
      j += 1
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      lines.push({ op: '-', text: left[i] })
      removed += 1
      i += 1
    } else {
      lines.push({ op: '+', text: right[j] })
      added += 1
      j += 1
    }
  }
  while (i < rows) { lines.push({ op: '-', text: left[i] }); removed += 1; i += 1 }
  while (j < cols) { lines.push({ op: '+', text: right[j] }); added += 1; j += 1 }
  return { lines, added, removed }
}

/**
 * 把一处差异渲染成宿主格式的指令片段。
 *
 * 标题沿用 `dsh-agent-instructions` 的 `Updated instructions from:` 写法，
 * 模型能认出这是「用这个替代之前那份」。`diff` 为 null 时改用 `fallbackText`。
 * @param {string} path 文件路径
 * @param {{ lines: Array<{ op: ' ' | '-' | '+', text: string }> } | null} diff 差异
 * @param {{ fallbackText?: string }} [options] 选项
 * @returns {string} 片段文本
 */
export function renderDiff(path, diff, options = {}) {
  const head = [
    '<system-reminder>',
    `Updated instructions from: ${path}`,
    '',
    'This file changed after it was loaded. Only the changed lines are below; use them in place of the previously loaded instructions from this file.',
    '',
  ]
  if (diff === null) {
    const fallback = typeof options.fallbackText === 'string' ? options.fallbackText : ''
    return [...head, '```text', fallback, '```', '</system-reminder>'].join('\n')
  }
  const body = diff.lines.map(line => (line.op === ' ' ? `  ${line.text}` : `${line.op} ${line.text}`))
  return [...head, '```text', ...body, '```', '</system-reminder>'].join('\n')
}


/**
 * 把多个文件的差异渲染成**一条**指令消息。
 *
 * 宿主自己的多文件更新就是「一个 `<system-reminder>` 里若干 `Updated instructions from:` 段」，
 * 沿用同一形状，模型与后续解析都不会意外。
 * @param {ReadonlyArray<{ path: string, diff: { lines: Array<{ op: ' ' | '-' | '+', text: string }> } | null, fallbackText?: string }>} items 每文件一项
 * @returns {string} 消息正文
 */
export function renderInstructionUpdate(items) {
  const parts = ['<system-reminder>']
  items.forEach((item, index) => {
    if (index > 0) parts.push('')
    parts.push(
      `Updated instructions from: ${item.path}`,
      '',
      'This file changed after it was loaded. Only the changed lines are below; use them in place of the previously loaded instructions from this file.',
      '',
      '```text',
    )
    if (item.diff === null) {
      parts.push(typeof item.fallbackText === 'string' ? item.fallbackText : '')
    } else {
      for (const line of item.diff.lines) {
        parts.push(line.op === ' ' ? `  ${line.text}` : `${line.op} ${line.text}`)
      }
    }
    parts.push('```')
  })
  parts.push('</system-reminder>')
  return parts.join('\n')
}
