import assert from 'node:assert/strict'
import { mergeInstructionMessages, parseInstructionMessage } from '../merge.js'

const OPEN = '<system-reminder>'
const CLOSE = '</system-reminder>'

const message = (seq, text, changes) => ({
  seq,
  message: {
    id: `m${seq}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'agent-instructions', form: 'instructions', changes },
  },
})

const baselineText = [
  OPEN,
  'The following workspace instructions may be relevant to your work.',
  '',
  'Instructions from: AGENTS.md',
  '',
  'goal: ship',
  'rule: be brief',
  '',
  'Instructions from: ~/.dsh/AGENTS.md',
  '',
  'global: always test',
  CLOSE,
].join('\n')

// ── 分段解析 ─────────────────────────────────────────────────────────
{
  const parsed = parseInstructionMessage(baselineText)
  assert.notEqual(parsed, null)
  assert.equal(parsed.sections.length, 2)
  assert.equal(parsed.sections[0].path, 'AGENTS.md')
  assert.ok(parsed.sections[0].lines.join('\n').includes('rule: be brief'))
  assert.equal(parsed.sections[1].path, '~/.dsh/AGENTS.md')

  // 更新消息只带一个文件，且有自己的说明段
  const updateText = [
    OPEN,
    'Updated instructions from: AGENTS.md',
    '',
    'This file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.',
    '',
    'goal: ship faster',
    'rule: be brief',
    CLOSE,
  ].join('\n')
  const update = parseInstructionMessage(updateText)
  assert.equal(update.sections.length, 1)
  assert.equal(update.sections[0].kind, 'update')
  assert.equal(update.sections[0].path, 'AGENTS.md')
}

// ── 非指令文本 / 结构异常一律返回 null（fail-open 的入口） ───────────
{
  assert.equal(parseInstructionMessage('随便一段话'), null)
  assert.equal(parseInstructionMessage(`${OPEN}\n没有标题\n${CLOSE}`), null)
  assert.equal(parseInstructionMessage(`${OPEN}\nInstructions from: A\n`), null, '缺少闭合标签')
  assert.equal(parseInstructionMessage(''), null)
  assert.equal(parseInstructionMessage(undefined), null)
}

// ── 合并：同一文件取最新，其他文件原样保留 ───────────────────────────
{
  const entries = [
    message(1, baselineText, [
      { action: 'set', scope: 'AGENTS.md', path: 'AGENTS.md', digest: 'd1' },
      { action: 'set', scope: '~/.dsh/AGENTS.md', path: '~/.dsh/AGENTS.md', digest: 'g1' },
    ]),
    message(2, [
      OPEN,
      'Updated instructions from: AGENTS.md',
      '',
      'This file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.',
      '',
      'goal: ship faster',
      'rule: be brief',
      CLOSE,
    ].join('\n'), [
      { action: 'replace', scope: 'AGENTS.md', path: 'AGENTS.md', digest: 'd2' },
    ]),
  ]

  const merged = mergeInstructionMessages(entries)
  assert.notEqual(merged, null)
  assert.ok(merged.text.includes('goal: ship faster'), '新内容必须进入合并结果')
  assert.equal(merged.text.includes('goal: ship\n'), false, '旧内容不得残留')
  assert.ok(merged.text.includes('global: always test'), '未变化的文件必须保留')
  // 按路径计数，而不是按标题字面：合并段沿用更新消息的标题也算同一段
  const reparsed = parseInstructionMessage(merged.text)
  assert.notEqual(reparsed, null, '合并结果必须仍是可解析的指令消息')
  assert.deepEqual(
    reparsed.sections.map(section => section.path),
    ['AGENTS.md', '~/.dsh/AGENTS.md'],
    '同一文件只保留一段，顺序沿用基线',
  )
  assert.ok(merged.text.startsWith(OPEN))
  assert.ok(merged.text.trimEnd().endsWith(CLOSE))

  const byPath = new Map(merged.changes.map(change => [change.path, change]))
  assert.equal(byPath.get('AGENTS.md').digest, 'd2', '合并消息必须带最新摘要，否则宿主会再注入一份')
  assert.equal(byPath.get('~/.dsh/AGENTS.md').digest, 'g1')
}

// ── 合并：新增文件追加，删除文件移除 ─────────────────────────────────
{
  const entries = [
    message(1, baselineText, [
      { action: 'set', scope: 'AGENTS.md', path: 'AGENTS.md', digest: 'd1' },
      { action: 'set', scope: '~/.dsh/AGENTS.md', path: '~/.dsh/AGENTS.md', digest: 'g1' },
    ]),
    message(2, [
      OPEN,
      'Additional instructions from: sub/AGENTS.md',
      '',
      'These instructions apply to work under `sub`.',
      '',
      'sub: use tabs',
      CLOSE,
    ].join('\n'), [
      { action: 'set', scope: 'sub/AGENTS.md', path: 'sub/AGENTS.md', digest: 's1' },
    ]),
    message(3, [
      OPEN,
      'Instructions removed: ~/.dsh/AGENTS.md',
      '',
      'The previously loaded instructions from this file no longer apply.',
      CLOSE,
    ].join('\n'), [
      { action: 'remove', scope: '~/.dsh/AGENTS.md', path: '~/.dsh/AGENTS.md' },
    ]),
  ]

  const merged = mergeInstructionMessages(entries)
  assert.notEqual(merged, null)
  assert.ok(merged.text.includes('sub: use tabs'), '后发现的文件必须并入')
  assert.equal(merged.text.includes('global: always test'), false, '被移除的文件不得保留')
  assert.equal(merged.changes.some(change => change.path === '~/.dsh/AGENTS.md'), false)
}

// ── 只有基线一条时不产生合并（无处可并）─────────────────────────────
{
  const only = [message(1, baselineText, [{ action: 'set', scope: 'AGENTS.md', path: 'AGENTS.md', digest: 'd1' }])]
  assert.equal(mergeInstructionMessages(only), null)
  assert.equal(mergeInstructionMessages([]), null)
}

// ── 任一条解析失败 → 整体放弃（fail-open）────────────────────────────
{
  const entries = [
    message(1, baselineText, [{ action: 'set', scope: 'AGENTS.md', path: 'AGENTS.md', digest: 'd1' }]),
    message(2, '格式不认识的一段文本', [{ action: 'replace', scope: 'AGENTS.md', path: 'AGENTS.md', digest: 'd2' }]),
  ]
  assert.equal(mergeInstructionMessages(entries), null)
}

console.log('merge.test.mjs: OK')
