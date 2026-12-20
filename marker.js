/**
 * 会话截断 — 共享标记常量。
 *
 * 前缀写进 `compaction/summary.summary` 与检查点正文，用于日志/查回识别本插件的截断；
 * 客户端旧宿主的折叠行徽标逻辑也用它区分截断与普通压缩（当前 DSH 0.3.0-rc.4 不渲染
 * 命令源折叠行，可见标记由 client.js 的 `ExcerptCommandRow` 提示条承担）。
 * Host 从本文件导入；Client bundle 无法 import 本文件，因此 client.js 内嵌同一字面量，
 * 并由 test/marker.test.mjs 断言两边完全一致。
 */

/** 截断摘要的固定前缀（含结尾空格）。 */
export const TRUNCATE_SUMMARY_PREFIX = '[session-excerpt] '

/**
 * 更名前写入日志的历史前缀。
 *
 * 前缀是**写入时**固化进日志的字面量：改名前的会话里躺着 `[session-rewind] `，
 * 若读取端只认新前缀，那些截断记录会在徽标和查回清单里凭空消失——数据还在，
 * 只是认不出来。因此读写分离：新记录一律写新前缀，读取端新旧都认。
 *
 * 更早的 `[session-truncate] ` 不在此列，那是更名前的一代，已确认无存活记录。
 */
export const LEGACY_TRUNCATE_SUMMARY_PREFIXES = ['[session-rewind] ']

/** 读取端接受的全部前缀，新前缀在前。 */
const RECOGNIZED_PREFIXES = [TRUNCATE_SUMMARY_PREFIX, ...LEGACY_TRUNCATE_SUMMARY_PREFIXES]

/**
 * 判断一段摘要文本是否来自本插件的截断。
 * @param {unknown} text 摘要文本
 * @returns {boolean} 命中任一已识别前缀时为 true
 */
export function isTruncateSummary(text) {
  return typeof text === 'string'
    && RECOGNIZED_PREFIXES.some(prefix => text.startsWith(prefix))
}
