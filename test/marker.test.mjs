import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  LEGACY_TRUNCATE_SUMMARY_PREFIXES,
  TRUNCATE_SUMMARY_PREFIX,
  isTruncateSummary,
} from '../marker.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

// ── 常量本体 ─────────────────────────────────────────────────────────
{
  assert.equal(TRUNCATE_SUMMARY_PREFIX, '[session-excerpt] ', '前缀应跟随插件名')
  assert.equal(isTruncateSummary(`${TRUNCATE_SUMMARY_PREFIX}任意内容`), true)
  assert.equal(isTruncateSummary('普通压缩摘要'), false)
  assert.equal(isTruncateSummary(''), false)
  assert.equal(isTruncateSummary(undefined), false)
  assert.equal(isTruncateSummary(123), false)
}

// ── 历史前缀：读得到，但不写 ─────────────────────────────────────────
// 前缀是写入时固化在日志里的字面量；改名后若只认新前缀，旧会话的截断记录
// 会在徽标和查回清单里静默消失（数据仍在，只是认不出来）。
{
  assert.deepEqual(
    LEGACY_TRUNCATE_SUMMARY_PREFIXES,
    ['[session-rewind] '],
    '历史前缀清单应只含改名前的上一代',
  )
  for (const legacy of LEGACY_TRUNCATE_SUMMARY_PREFIXES) {
    assert.equal(isTruncateSummary(`${legacy}更早的 12 条内容已从上下文截断`), true, '旧前缀必须仍被识别')
  }
  assert.equal(
    isTruncateSummary('[session-truncate] 更早一代的旧记录'),
    false,
    '更早的一代已确认无存活记录，不再兼容',
  )
}

// ── 跨层一致性：客户端内嵌字面量必须与 Host 完全一致 ─────────────────
{
  const clientSource = readFileSync(join(root, 'client.js'), 'utf8')
  const declared = /const TRUNCATE_SUMMARY_PREFIX = '([^']*)'/u.exec(clientSource)
  assert.notEqual(declared, null, 'client.js 必须内嵌 TRUNCATE_SUMMARY_PREFIX 常量')
  assert.equal(
    declared[1],
    TRUNCATE_SUMMARY_PREFIX,
    'client.js 与 marker.js 的前缀必须逐字一致，否则徽标会静默不显示',
  )

  // 历史前缀清单同样不能漂移，否则旧会话的徽标只在 Host 侧被认出来。
  // 按整行取数组字面量：前缀本身含 `]`，用 `[^\]]*` 会在字符内部截断。
  const declaredLegacy = /const LEGACY_TRUNCATE_SUMMARY_PREFIXES = (\[[^\n]*\])/u.exec(clientSource)
  assert.notEqual(declaredLegacy, null, 'client.js 必须内嵌 LEGACY_TRUNCATE_SUMMARY_PREFIXES 常量')
  const clientLegacy = [...declaredLegacy[1].matchAll(/'([^']*)'/gu)].map(match => match[1])
  assert.deepEqual(clientLegacy, LEGACY_TRUNCATE_SUMMARY_PREFIXES, '两端的历史前缀清单必须一致')

  // 客户端只能从节点数据里读 summary，不应另造别名常量。
  assert.equal(
    (clientSource.match(/const TRUNCATE_SUMMARY_PREFIX = /gu) ?? []).length,
    1,
    'client.js 中该常量只应声明一次',
  )
}

// ── 写入端确实使用了该前缀 ───────────────────────────────────────────
{
  const hostSource = readFileSync(join(root, 'truncate.js'), 'utf8')
  assert.ok(
    hostSource.includes('TRUNCATE_SUMMARY_PREFIX'),
    'truncate.js 必须引用共享前缀，而不是自己拼字符串',
  )
  assert.equal(
    hostSource.includes("'[session-excerpt] '"),
    false,
    'truncate.js 不应重复硬编码前缀字面量',
  )
  assert.equal(
    hostSource.includes("'[session-rewind] '"),
    false,
    '写入端不得再产出历史前缀',
  )
}

console.log('marker.test.mjs: OK')
