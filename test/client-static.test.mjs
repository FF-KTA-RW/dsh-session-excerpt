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
    source.includes('/excerpt --upto ${seq}'),
    '按钮必须把 seq 编码成 --upto 参数传给宿主命令',
  )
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

// ── 截断上限按钮与三档取值 ───────────────────────────────────────────
{
  assert.ok(source.includes('设为截断上限'), '必须提供上限按钮')
  assert.ok(
    source.includes('/excerpt --floor ${value}'),
    '上限按钮必须通过宿主命令设置，而不是自己记状态',
  )
  for (const id of ['system', 'prompt', 'at']) {
    assert.ok(source.includes(`{ id: '${id}',`), `菜单必须包含 ${id} 档`)
  }
  assert.ok(source.includes('`at:${seq}`'), '「从此处」档必须把 seq 编码进 at: 取值')
  assert.ok(source.includes('runFloor'), '上限按钮必须通过注入拿 runFloor')
  assert.ok(source.includes('runExcerpt, runFloor'), '两个按钮共用同一次槽位注册')
  assert.ok(source.includes("role: 'menuitem'"), '菜单项必须具备 menuitem 语义')
  assert.ok(source.includes('role: \'alert\''), '设置失败必须可见')
}

console.log('client-static.test.mjs: OK')