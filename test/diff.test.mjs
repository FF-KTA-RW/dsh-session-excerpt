import assert from 'node:assert/strict'
import { diffLines, maxLinesExceeded, renderDiff } from '../diff.js'

const text = (lines) => lines.join('\n') + '\n'

// ── 基本差异 ─────────────────────────────────────────────────────────
{
  const diff = diffLines(text(['a', 'b', 'c']), text(['a', 'B', 'c']))
  assert.notEqual(diff, null)
  assert.equal(diff.added, 1)
  assert.equal(diff.removed, 1)
  assert.ok(diff.lines.some(l => l.op === '-' && l.text === 'b'))
  assert.ok(diff.lines.some(l => l.op === '+' && l.text === 'B'))
  assert.ok(diff.lines.some(l => l.op === ' ' && l.text === 'a'))
}

// ── 纯新增 / 纯删除 / 无变化 ─────────────────────────────────────────
{
  const added = diffLines(text(['a']), text(['a', 'b', 'c']))
  assert.equal(added.added, 2)
  assert.equal(added.removed, 0)

  const removed = diffLines(text(['a', 'b']), text(['a']))
  assert.equal(removed.removed, 1)

  const same = diffLines(text(['a']), text(['a']))
  assert.equal(same.added, 0)
  assert.equal(same.removed, 0)
  assert.equal(same.lines.length, 1)
}

// ── 空文本与非字符串 ─────────────────────────────────────────────────
{
  assert.equal(diffLines('', '').added, 0)
  const fromEmpty = diffLines('', text(['a', 'b']))
  assert.equal(fromEmpty.added, 2)
  assert.equal(diffLines(undefined, 'x'), null)
  assert.equal(diffLines('x', null), null)
}

// ── 渲染：带宿主标题与说明 ───────────────────────────────────────────
{
  const rendered = renderDiff('AGENTS.md', diffLines(text(['a', 'b']), text(['a', 'c'])))
  assert.ok(rendered.includes('Updated instructions from: AGENTS.md'))
  assert.ok(rendered.includes('- b'))
  assert.ok(rendered.includes('+ c'))
  assert.ok(rendered.includes('<system-reminder>'))
  assert.ok(rendered.trimEnd().endsWith('</system-reminder>'))

  // diff 不可用时退回全文
  const fallback = renderDiff('AGENTS.md', null, { fallbackText: 'full text' })
  assert.ok(fallback.includes('full text'))
}

// ── 行数上限 ─────────────────────────────────────────────────────────
{
  assert.equal(maxLinesExceeded('a\nb\nc\n', 2), true)
  assert.equal(maxLinesExceeded('a\nb\n', 2), false)
  assert.equal(maxLinesExceeded(undefined, 2), false)
}

console.log('diff.test.mjs: OK')
