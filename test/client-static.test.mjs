/**
 * 客户端模块的静态契约检查。
 *
 * 这些断言对应一次真实故障：按钮与弹窗都正常，点击后才报
 * `cannot get property "remote.commands" without inject`——
 * 原因是只拿到了 `remote` 代理却没声明 `remote.commands` 这个独立注入键。
 * 这类错误静态可查，且不进浏览器就发现不了，所以在这里钉死。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const source = readFileSync(join(root, 'client.js'), 'utf8')

// 注释里写命令用法是正常的，前缀检查只看代码行。
const codeOnly = source.split(/\r?\n/u).filter(line => !/^\s*(\*|\/\/|\/\*)/u.test(line)).join('\n')

// ── 模块形态 ─────────────────────────────────────────────────────────
{
  assert.ok(
    source.includes('window.__ModuleLoader__.load('),
    'client.js 必须通过 __ModuleLoader__.load 注册',
  )
  assert.ok(
    source.includes("id: 'dsh-session-excerpt'"),
    '模块 id 必须等于包名',
  )
  assert.ok(
    source.includes('factory: (require) =>'),
    '必须使用 factory 形式',
  )
}

// ── 注入声明 ─────────────────────────────────────────────────────────
{
  const injectMatch = /inject: \[([^\]]*)\]/u.exec(source)
  assert.notEqual(injectMatch, null, '必须导出 inject 数组')
  const declared = injectMatch[1]

  for (const key of ['slots', 'remote', 'remote.commands']) {
    assert.ok(
      declared.includes(`'${key}'`),
      `inject 必须声明 '${key}'（缺 'remote.commands' 会在点击时抛 without inject）`,
    )
  }
}

// ── 不得绕过注入守卫拿 remote 子属性 ─────────────────────────────────
{
  assert.equal(
    /resolve\('remote'\)/u.test(source),
    false,
    '不得用 resolve(\'remote\') 取代理后再读子属性；应直接使用 ctx.remote.commands',
  )
  assert.ok(
    source.includes('ctx.remote.commands.execute('),
    '必须通过 ctx.remote.commands.execute 调用宿主命令',
  )
}

// ── 截断语义：命令名与参数格式 ───────────────────────────────────────
{
  assert.ok(
    source.includes('`--upto ${seq}`'),
    '按钮必须把 seq 编码成 --upto 参数传给宿主命令',
  )
  // 只看代码行：注释里写用法是正常的，不能算重复前缀。

  assert.equal(codeOnly.includes('/excerpt --upto'), false, '参数里不得重复命令前缀')
}

// ── 两个槽位都注册 ───────────────────────────────────────────────────
{
  assert.ok(
    source.includes("'conversation.chat.assistant-actions'"),
    '必须注册「截断」按钮槽',
  )
  assert.ok(
    source.includes("'conversation.chat.turnTail'"),
    '必须注册「已截断」徽标槽',
  )
}

// ── 失败要能被看到，不能静默 ─────────────────────────────────────────
{
  assert.ok(
    source.includes("role: 'alert'"),
    '错误必须以 role=alert 呈现给用户',
  )
}

// ── 截断上限：每轮按钮 + 顶部控件 ──────────────────────────────────
{
  // 每轮按钮：设置/清除锚点
  assert.ok(source.includes('设为截断上限'), '必须提供上限按钮')
  assert.ok(source.includes('已设为截断上限'), '已设置时必须能看出来')
  // 参数里不得再带命令名：runCommand 统一拼前缀，重复会变成 /excerpt /excerpt，
  // 宿主按第一个 token 认命令名，剩下的整串当参数，直接判用法错误（实测三个锚点全部失败）。
  assert.equal(codeOnly.includes('/excerpt --anchor'), false, '参数里不得重复命令前缀')
  assert.ok(
    source.includes('`--anchor ${seq}`'),
    '设置锚点必须走宿主命令，而不是客户端自记状态',
  )
  assert.ok(source.includes("'--anchor none'"), '再次点击必须能清除锚点')
  assert.ok(source.includes("'data-dsh-seq'"), '按钮要挂 seq，顶部跳转才找得到目标')

  // 顶部控件：开关 + 跳转
  assert.ok(
    source.includes("'conversation.session.header.utilities'"),
    '开关与跳转放在会话页顶部，而不是每轮对话后面',
  )
  assert.ok(source.includes('--keep-prompt ${keep ?'), '开关必须走宿主命令')
  assert.ok(source.includes('/excerpt ${args}'), '命令执行器负责拼出 /excerpt 前缀')
  assert.ok(source.includes('跳转至截断上限'), '必须提供跳转入口')
  assert.ok(source.includes('scrollIntoView'), '跳转要真的滚动')
  assert.ok(source.includes('第 ${floor.turn} 轮'), '悬停要能显示轮次')
  assert.ok(source.includes('在当前视图之外'), '目标不可见时必须有降级提示')

  // 镜像与错误可见性
  assert.ok(source.includes('localStorage'), '客户端镜像要能跨刷新保留')
  assert.ok(source.includes("role: 'alert'"), '设置失败必须可见')

  // 组件定义在 apply 之外，作用域里没有 ctx；必须经注入拿执行器。
  // 真实故障：顶部开关点击报 "ctx is not defined"。
  {
    const beforeApply = source.slice(0, source.indexOf('function apply(ctx)'))
    assert.equal(beforeApply.includes('ctx.'), false, '组件作用域不得直接引用 ctx，命令执行器要通过 inject 注入')
    assert.ok(source.includes("inject: () => ({ runCommand })"), '顶部控件必须注入 runCommand')
  }
  // 命令「执行成功」但返回 kind=error 时也算失败，否则界面会翻转到未生效的状态。
  assert.ok(source.includes("outcome.kind === 'error'"), '必须识别命令返回值里的错误')
  // 宿主的命令返回值是 { commandId, result: { kind, text } }，读错一层会同时导致
  // 「轮次显示成 seq」和「设置失败却翻转按钮」。
  assert.ok(source.includes('settled?.result'), '必须从 value.result 里取命令结果')
  assert.ok(source.includes("outcome.kind === 'error'"), '必须识别结果里的错误')
  // 截断会把它所在回合的尾部换掉，提示要浮层显示——顶栏小字太不显眼。
  assert.ok(source.includes('showToast'), '截断结果需要可见的提示')
  assert.ok(source.includes('dsh-excerpt-toast'), '提示要浮层渲染')
  assert.ok(source.includes("'shell.overlay'"), '浮层挂在 shell.overlay，脱离顶栏裁剪')
  assert.ok(source.includes(':active:not(:disabled)'), '按钮要有按压反馈')
  // 旧的三档菜单应当已经退场
  assert.equal(source.includes('FLOOR_OPTIONS'), false, '三档菜单已被开关 + 锚点取代')
}

// ── 延续重组 ──────────────────────────────────────────────────────────
{
  assert.ok(source.includes('延续重组'), '必须提供延续重组按钮')
  assert.ok(source.includes("'data-dsh-truncate': 'carry'"), '按钮挂 carry 标记')
  assert.ok(source.includes('function CarryAction'), '按钮是每轮操作行的第三个组件')
  assert.ok(source.includes('E(CarryAction, props)'), '操作行必须渲染延续重组按钮')
  assert.ok(source.includes('runCarry'), '必须走宿主命令而不是客户端复制')
  assert.ok(source.includes("const commandLine = seq === undefined ? '/carry' : `/carry --to ${seq}`"), 'carry 带截止位置时必须用 --to <seq> 命令行')
  assert.ok(source.includes('executeCommand(sessionId, commandLine)'), 'carry 经统一命令执行器执行')
  assert.ok(source.includes('const { messageId, useChat, sessionId, runCarry } = props'), 'CarryAction 要拿到 messageId/useChat 才能定位所在的回答')
  assert.ok(source.includes('if (finalNode?.messageId === messageId && typeof finalNode.seq === \'number\') return finalNode.seq'), 'CarryAction 复用回答的 finalNode.seq 取法')
  assert.ok(source.includes('.then(() => runCarry(sessionId, seq))'), '确认时必须把本回答的 seq 传给 runCarry')
  assert.ok(source.includes('点击“确定”将把当前上下文中保留到这条回答为止的对话复制为一个新会话'), '确认框要说明保留到这条回答为止')
  assert.ok(source.includes('这条回答之后的内容不会带过去'), '确认框要说明之后的内容不带')
  assert.ok(source.includes('保留到这条回答为止，把当前保留的对话复制为一个新会话'), '按钮 title 要说明截止位置')
  assert.ok(source.includes("executeCommand(sessionId, `/excerpt ${args}`)"), 'excerpt 仍走统一的命令执行器')
  assert.ok(source.includes('ctx.remote.commands.execute('), '所有命令都经注入守卫的 remote.commands 执行')
  assert.ok(source.includes('openSession'), '成功后要切到新会话')
  assert.ok(source.includes('uiWorkspace'), '使用客户端的 uiWorkspace 服务打开会话')
  assert.ok(source.includes('未能自动切换，请从侧边栏打开新会话'), '自动打开失败要有降级说明')
  assert.ok(source.includes('CARRY_SESSION_ID'), '从命令文本里提取新会话 id')
  assert.ok(source.includes("resolve('sessions')") && source.includes('sessions.refresh()'), '自动打开前必须刷新客户端会话列表（否则新会话不在列表里打不开）')
  assert.ok(source.includes("ctx.on('command/executed'"), '手敲 /carry 后要监听命令执行事件并刷新会话列表')
  assert.ok(source.includes("name !== 'carry' || result?.kind !== 'success'"), '只对成功的 carry 命令刷新侧栏')
  assert.ok(source.includes('inject: () => ({ runExcerpt, runFloor, runCarry })'), '按钮所需执行器经槽位注入')
  assert.ok(source.includes("title = '会话截断'"), '确认框参数化后默认仍是截断文案')
  assert.ok(source.includes('并自动打开它。'), '确认框要说明会创建并打开新会话')
  // 组件定义在 apply 之外，不能直接引用 ctx
  {
    const between = source.slice(source.indexOf('function CarryAction'), source.indexOf('function apply(ctx)'))
    assert.equal(/\bctx\./.test(between), false, 'CarryAction 内不得直接引用 ctx')
  }
}

// ── 截断提示条：excerpt 命令专属视图 ──────────────────────────────
{
  assert.ok(source.includes('function ExcerptCommandRow'), '必须有 excerpt 命令专属渲染组件')
  assert.ok(source.includes('function isTruncateCommandOutcome'), '必须有成功截断判定函数')
  assert.ok(source.includes("name: 'conversation.chat.commandview'") && source.includes("key: 'excerpt'"), '只向 commandview 槽位的 excerpt key 注册')
  assert.ok(source.includes("}, ExcerptCommandRow)"), 'commandview excerpt 渲染组件必须用 ExcerptCommandRow')
  assert.equal(source.includes("name: 'conversation.chat.node'"), false, '不得注册 conversation.chat.node（会覆盖宿主 compaction 渲染并波及其它压缩）')
  assert.ok(source.includes("outcome.kind === 'success'") && source.includes('Number.isSafeInteger(outcome.sourceEventSeq) && outcome.sourceEventSeq >= 0'), '仅带有效 sourceEventSeq 的 success 才是截断提示条')
  assert.ok(source.includes("'data-dsh-truncate': 'marker'"), '成功截断要渲染独立提示条')
  assert.ok(source.includes("'data-dsh-truncate': 'command'"), '其它 excerpt 命令要渲染中性命令行')
  assert.ok(source.includes('上下文已截断'), '提示条标题要写「上下文已截断」')
  assert.ok(source.includes('正在执行…') && source.includes('命令失败。') && source.includes('命令完成。'), '中性命令行要覆盖运行中/失败/成功三种兜底文本')
  assert.ok(source.includes('const running = outcome === null || outcome === undefined') && source.includes("const state = running ? 'running' : failed ? 'error' : 'ok'"), '中性命令行状态需含 running/error/ok')
  assert.ok(source.includes('dsh-excerpt-marker-card') && source.includes('dsh-excerpt-command-title'), '标记与中性行样式类必须存在')
  assert.ok(source.includes('dsh-excerpt-marker-title'), '独立提示条有独立标题样式')
  assert.ok(source.includes('dsh-excerpt-marker-line'), '独立提示条左右细线')
}

// ── 常驻截断摘要：过程组折叠时仍可见 ────────────────────────────────
{
  assert.ok(source.includes('function ExcerptDockNotice'), '必须有输入框下方的常驻截断摘要组件')
  assert.ok(source.includes('function latestTruncateCommand'), '常驻摘要应取最新一次成功截断')
  assert.ok(
    source.includes("name: 'conversation.composer.dock'") && source.includes('}, ExcerptDockNotice)'),
    '常驻摘要必须注册到输入框下方 composer.dock 槽位',
  )
  assert.ok(source.includes("'data-dsh-truncate': 'dock'"), '常驻摘要挂独立 dock 标记')
  assert.ok(source.includes("role: 'status'"), '常驻摘要要有状态角色')
  assert.ok(
    /const latest = useSnap\(snapshot => latestTruncateCommand\(snapshot\)\)/.test(source),
    '组件要通过 useChat selector 读取最新截断，不能缓存过期的节点',
  )
  assert.ok(
    /if \(node\?\.kind !== 'command' \|\| node\.data\?\.name !== 'excerpt'\) continue/.test(source)
      && /if \(!isTruncateCommandOutcome\(node\.data\.outcome\)\) continue/.test(source),
    '常驻摘要只认真实成功截断，不把设上限/报错/其它命令当作截断',
  )
  assert.ok(
    /if \(latest === undefined \|\| node\.data\.seq > latest\.seq\) latest = node\.data/.test(source),
    '多次截断时取 seq 最大的最新一次',
  )
  assert.ok(
    source.includes('typeof props?.useChat') && source.includes('useNoopSelector'),
    '槽位未提供 useChat 时必须安全降级',
  )
  assert.ok(source.includes('.dsh-excerpt-dock') && source.includes('.dsh-excerpt-dock-detail'), '常驻摘要需要可截断的长文样式')
}

// ── 边界标记：TurnTail 槽位（方案 A） ─────────────────────────────────
{
  assert.ok(source.includes('function deriveExcerptBoundary'), '必须从会话事件推导权威的 floor / 截断边界状态')
  assert.ok(source.includes('function readExcerptBoundary'), '必须按会话事件源缓存并读取边界状态')
  assert.ok(source.includes('function ExcerptBoundary'), '必须提供 TurnTail 边界组件')
  assert.ok(source.includes('function ExcerptBoundaryRow'), '边界展示行应独立成组件')
  assert.ok(source.includes('React.useSyncExternalStore'), '边界组件应订阅会话事件源，而非只读 localStorage 镜像')
  assert.ok(
    source.includes('event.type === FLOOR_RECORD_TYPE') && source.includes("FLOOR_RECORD_TYPE = 'plugin:session-excerpt/floor'"),
    '上限标记必须读取宿主权威的 plugin:session-excerpt/floor 记录',
  )
  assert.ok(
    source.includes("source?.kind !== 'compact-checkpoint'") && source.includes("op?.op !== 'replace'")
      && source.includes('op.endSeq < op.startSeq'),
    '截断边界必须来自带 replace startSeq/endSeq 的 compact-checkpoint',
  )
  assert.ok(
    source.includes('isTruncateSummary(text)'),
    '只把本插件写入的截断检查点当作边界，不误认宿主 /compact 检查点',
  )
  assert.ok(
    source.includes('floor.at === seq') && source.includes('truncation.endSeq === seq'),
    '分别按截断上限 seq 与截断终点 endSeq 精确匹配所在 Turn 的 footer',
  )
  assert.ok(
    source.includes('subscribeBoundary') && source.includes('readBoundary') && source.includes('eventSource'),
    'TurnTail 注册需通过 session binding 的 eventSource 注入订阅与读取函数',
  )
  assert.ok(
    source.includes("name: 'conversation.chat.turnTail'") && source.includes("id: `${NS}.boundary`")
      && source.includes('}, ExcerptBoundary)'),
    '边界组件必须注册到 conversation.chat.turnTail 槽位',
  )
  assert.ok(
    source.includes("'data-dsh-truncate': 'boundary'") && source.includes("'data-boundary-kind': kind"),
    '边界行挂独立 boundary 标记与 truncated/limit 两种 kind',
  )
  assert.ok(
    source.includes('截断边界到此') && source.includes('截断上限 · 保留到此回答'),
    '截断边界与上限标记必须是两种不同文案',
  )
  assert.ok(
    source.includes('之后的内容才会在截断时移出当前上下文'),
    '设上限尚未截断，文案不能声称内容已移出',
  )
  assert.ok(source.includes('.dsh-excerpt-boundary-line') && source.includes('.dsh-excerpt-boundary-card'), '边界条需要左右线与卡片样式')
  assert.ok(
    source.includes('[data-boundary-kind="limit"]') && source.includes('dashed'),
    '上限标记需用虚线与真实截断边界区分',
  )
  assert.ok(
    source.includes("'truncated'") && source.includes("'limit'"),
    '边界组件必须覆盖截断边界和上限两种呈现',
  )
  assert.ok(source.includes('event.type === \'user/message\'') || source.includes("event.type !== 'user/message'"), '推导只把 user/message 检查点作为截断记录')
}

console.log('client-static.test.mjs: OK')
