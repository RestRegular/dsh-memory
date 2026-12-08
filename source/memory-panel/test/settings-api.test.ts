import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleRequest } from '../lib/index.js'
import { LocalMemoryService } from '../../memory-local/src/index.ts'
import { defaultInjectSettings } from '../../memory-local/src/inject-settings.ts'

const ROUTE = '/memory/api'
const LOOPBACK = { host: '127.0.0.1:19387' }

function ctxWith(service) {
  return { get: (name) => (name === 'memory' ? service : undefined), logger: { warn() {} } }
}

function fakeRes() {
  const out = { status: null, body: null }
  return {
    out,
    writeHead(status) { out.status = status },
    end(text) { try { out.body = JSON.parse(text) } catch { out.body = text } },
  }
}

const get = (url) => ({ url, method: 'GET', headers: LOOPBACK })
const post = (url, body) => ({
  url,
  method: 'POST',
  headers: LOOPBACK,
  async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
})

test('面板 /settings:GET 返回默认设置', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-settings-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    const res = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, get(`${ROUTE}/settings`), res)
    assert.equal(res.out.status, 200)
    assert.equal(res.out.body.ok, true)
    assert.equal(res.out.body.value.recall.enabled, true)
    assert.equal(res.out.body.value.turnEnd.enabled, false)
    // 0.60.0：整理记忆 / 每条注入通道的提示词都可改，但**默认留空**
    // （空串 = 用内置默认，注入时由 resolvePrompt 折；设置层不再铺默认文案）。
    for (const [group, key] of [
      ['organize', 'prompt'],
      ['recall', 'prompt'],
      ['impression', 'prompt'],
      ['digest', 'prompt'],
      ['digest', 'hintPrompt'],
      ['digest', 'hintFooter'],
      ['policy', 'prompt'],
      ['rules', 'prompt'],
      ['rules', 'deltaPrompt'],
      ['procedures', 'prompt'],
      ['turnEnd', 'prompt'],
    ]) {
      const value = res.out.body.value[group][key]
      assert.equal(typeof value, 'string', `${group}.${key} 应是可改的字符串`)
      assert.equal(value, '', `${group}.${key} 的默认值应为空串（= 用内置默认）`)
    }
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板 /settings/defaults:内置默认提示词逐字段非空,供「填入默认提示词」按钮用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-settings-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    const res = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, get(`${ROUTE}/settings/defaults`), res)
    assert.equal(res.out.status, 200)
    assert.equal(res.out.body.ok, true)
    const value = res.out.body.value
    for (const [group, key] of [
      ['organize', 'prompt'],
      ['recall', 'prompt'],
      ['impression', 'prompt'],
      ['digest', 'prompt'],
      ['digest', 'hintPrompt'],
      ['digest', 'hintFooter'],
      ['policy', 'prompt'],
      ['rules', 'prompt'],
      ['rules', 'deltaPrompt'],
      ['procedures', 'prompt'],
      ['turnEnd', 'prompt'],
    ]) {
      const text = value[group][key]
      assert.equal(typeof text, 'string', `${group}.${key} 应给出字符串`)
      assert.ok(text.trim().length > 0, `${group}.${key} 的内置默认不能为空`)
    }
    // 与注入路径用的是同一份常量：策略段就是 POLICY_TEXT。
    assert.ok(value.policy.prompt.startsWith('## 记忆系统'))
    assert.ok(value.organize.prompt.includes('整理当前工作区的记忆'))
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板 /settings:POST 可改注入提示词,留空存空串(= 用内置默认)并持久化', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-settings-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    const res = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, post(`${ROUTE}/settings`, {
      turnEnd: { enabled: true, prompt: '记一条再走。' },
      rules: { prompt: '规则头' },
      policy: { prompt: '## 我的策略' },
    }), res)
    assert.equal(res.out.status, 200)
    assert.equal(res.out.body.value.turnEnd.prompt, '记一条再走。')
    assert.equal(res.out.body.value.rules.prompt, '规则头')
    assert.equal(res.out.body.value.policy.prompt, '## 我的策略')
    // 没传的通道保持默认（空串 = 用内置默认）
    assert.equal(res.out.body.value.digest.prompt, '')

    // 清空 = 存空串，注入时再折成内置默认（设置里要能看出"还在吃默认"）。
    const cleared = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, post(`${ROUTE}/settings`, { turnEnd: { prompt: '' } }), cleared)
    assert.equal(cleared.out.body.value.turnEnd.prompt, defaultInjectSettings.turnEnd.prompt)
    assert.equal(cleared.out.body.value.turnEnd.prompt, '')

    svc.flushSync()
    const reopened = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
    assert.equal(reopened.injectSettings().rules.prompt, '规则头')
    assert.equal(reopened.injectSettings().turnEnd.enabled, true)
    reopened.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板 /settings:POST 合并补丁、夹紧越界值,并持久化', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-settings-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    const res = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, post(`${ROUTE}/settings`, { digest: { enabled: false, topK: 3 }, rules: { maxItems: 999 } }), res)
    assert.equal(res.out.status, 200)
    assert.equal(res.out.body.value.digest.enabled, false)
    assert.equal(res.out.body.value.digest.topK, 3)
    assert.equal(res.out.body.value.rules.maxItems, 40)

    const again = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, get(`${ROUTE}/settings`), again)
    assert.equal(again.out.body.value.digest.enabled, false)
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('面板 /create:新建规则;非法 scope 返回 400', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-create-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    const ok = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, post(`${ROUTE}/create`, {
      scope: 'global', kind: 'rule', content: '发布前必须跑 npm test', importance: 0.9,
    }), ok)
    assert.equal(ok.out.status, 200)
    assert.equal(ok.out.body.value.record.kind, 'rule')
    assert.equal(svc.listSync({ scopes: ['global'], kind: 'rule' }).length, 1)

    const bad = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, post(`${ROUTE}/create`, { scope: 'project', content: 'x' }), bad)
    assert.equal(bad.out.status, 400)
    assert.equal(bad.out.body.error.code, 'SCOPE_INVALID')
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板 /export + /import:文本往返,重复导入跳过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-io-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    await svc.save({ scope: 'global', kind: 'fact', content: '导出用的一条' })
    const exported = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, get(`${ROUTE}/export`), exported)
    assert.equal(exported.out.status, 200)
    assert.equal(exported.out.body.value.version, 1)
    assert.equal(exported.out.body.value.records.length, 1)
    assert.equal(exported.out.body.value.records[0].content, '导出用的一条')
    assert.equal('vector' in exported.out.body.value.records[0], false)

    const imported = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, post(`${ROUTE}/import`, exported.out.body.value), imported)
    assert.equal(imported.out.status, 200)
    assert.equal(imported.out.body.value.imported, 0)
    assert.equal(imported.out.body.value.skipped, 1)
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板 /records:旧记录带上 supersededBy,新记录带 supersedes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-supersede-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    const old = await svc.save({ scope: 'global', kind: 'fact', content: '端口是 3000' })
    const fixed = await svc.save({ scope: 'global', kind: 'fact', content: '端口改为 4000', supersedes: old.id })
    const res = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, get(`${ROUTE}/records?scope=global`), res)
    const records = res.out.body.value.records
    assert.equal(records.find((r) => r.id === fixed.id).supersedes, old.id)
    assert.equal(records.find((r) => r.id === old.id).supersededBy, fixed.id)
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板 /records:跨作用域修正也让旧记录带 supersededBy（0.52.0）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-cross-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    // 旧记录在 global，修正版在自定义作用域：反查必须扫全部 scope。
    const old = await svc.save({ scope: 'global', kind: 'fact', content: '旧口径' })
    const fixed = await svc.save({ scope: 'dsh-plugin-dev', kind: 'fact', content: '新口径', supersedes: old.id })
    const res = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, get(`${ROUTE}/records?scope=global`), res)
    const records = res.out.body.value.records
    assert.equal(records.find((r) => r.id === old.id).supersededBy, fixed.id, '跨作用域修正的旧记录也标出被谁修正')
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板 /records:q 传 ID 时按 id 过滤（0.52.0）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-idsearch-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    const target = await svc.save({ scope: 'global', kind: 'fact', content: '目标记录' })
    await svc.save({ scope: 'global', kind: 'fact', content: '另一条记录' })
    const res = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, get(`${ROUTE}/records?q=${target.id}`), res)
    const records = res.out.body.value.records
    assert.equal(records.length, 1, '粘完整 ID 只命中目标记录')
    assert.equal(records[0].id, target.id)
    // 8 位短 id 前缀也可命中
    const short = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, get(`${ROUTE}/records?q=${target.id.slice(0, 8)}`), short)
    assert.equal(short.out.body.value.records[0]?.id, target.id, '8 位短 id 命中')
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板 /update:编辑内容后作废旧向量并立即请求重建', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-update-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    const rec = await svc.save({ scope: 'global', kind: 'fact', content: '旧内容' })
    const scopeStore = svc.store.peek('global')!
    scopeStore.vectors.set(rec.id, new Float32Array([1, 0, 0, 0]))
    const calls: Array<[string, string]> = []
    const memory = {
      store: svc.store,
      scopeStats: () => svc.scopeStats(),
      reindexRecord: (scope: string, id: string) => { calls.push([scope, id]); return Promise.resolve(true) },
    }
    const ctx = { get: (name: string) => (name === 'memory' ? memory : undefined), logger: { warn() {} } }
    const res = fakeRes()
    await handleRequest(ctx, ROUTE, post(`${ROUTE}/update`, { id: rec.id, content: '新内容' }), res)
    assert.equal(res.out.status, 200)
    assert.equal(scopeStore.vectors.has(rec.id), false, '旧向量从内存删掉')
    assert.equal(scopeStore.vectorsDirty, true, '旧向量要从磁盘作废')
    for (let i = 0; i < 4; i++) await Promise.resolve()
    assert.deepEqual(calls, [['global', rec.id]], '立即请求重建这一条')
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板 /embed/reindex:后台触发重建并返回记录数', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-reindex-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    let called = 0
    const memory = {
      store: svc.store,
      scopeStats: () => [{ scope: 'global', records: 7, pendingEmbeds: 0 }],
      reindexAll: () => { called += 1; return { total: 7, queued: 7 } },
    }
    const ctx = { get: (name: string) => (name === 'memory' ? memory : undefined), logger: { warn() {} } }
    const res = fakeRes()
    await handleRequest(ctx, ROUTE, post(`${ROUTE}/embed/reindex`, {}), res)
    assert.equal(res.out.status, 200)
    assert.equal(res.out.body.value.scheduled, true)
    assert.equal(res.out.body.value.records, 7)
    assert.equal(called, 1)
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板 /audit:返回注入半边挂载的审计记录,可按 session 过滤', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-audit-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    svc.attachInjectAudit({
      list(sessionId?: string) {
        const entries = [
          { at: 1, sessionId: 's1', trigger: 'turn_start' },
          { at: 2, sessionId: 's2', trigger: 'tool_failure' },
        ]
        return sessionId === undefined ? entries : entries.filter((entry) => entry.sessionId === sessionId)
      },
    })
    const all = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, get(`${ROUTE}/audit`), all)
    assert.equal(all.out.status, 200)
    assert.equal(all.out.body.value.entries.length, 2)

    const one = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, get(`${ROUTE}/audit?session=s2`), one)
    assert.equal(one.out.status, 200)
    assert.deepEqual(one.out.body.value.entries.map((entry) => entry.trigger), ['tool_failure'])
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板 /audit v2:查询过滤、分页游标、stats 与 store 解耦', async () => {
  const seen: unknown[] = []
  const page = {
    entries: [{ schemaVersion: 2, id: 's1:2', seq: 2, at: 2, sessionId: 's1', kind: 'evaluation', channel: 'recall', stage: 'searched', outcome: 'success' }],
    total: 9,
    nextCursor: '2',
    stats: { entries: 9, capacity: 200, perSessionCapacity: 200, dropped: 1, writeErrors: 0, persistence: 'memory', lastRecordedAt: 2 },
  }
  const memory = {
    // 故意没有 store：审计路由不应被无关的 store 检查挡住。
    injectAuditPage(query: unknown) { seen.push(query); return page },
    injectAuditStats() { return page.stats },
  }
  const res = fakeRes()
  await handleRequest(ctxWith(memory), ROUTE, get(`${ROUTE}/audit?session=s1&limit=2&channel=recall&problem=1&since=1`), res)
  assert.equal(res.out.status, 200)
  assert.equal(res.out.body.value.total, 9)
  assert.equal(res.out.body.value.nextCursor, '2')
  assert.equal(res.out.body.value.stats.dropped, 1)
  assert.equal(res.out.body.value.query.sessionId, 's1')
  assert.equal(res.out.body.value.query.limit, 2)
  assert.equal(res.out.body.value.query.problem, true)
  assert.deepEqual(seen[0], { sessionId: 's1', channel: 'recall', problem: true, since: 1, limit: 2 })

  const stats = fakeRes()
  await handleRequest(ctxWith(memory), ROUTE, get(`${ROUTE}/audit/stats`), stats)
  assert.equal(stats.out.body.value.capacity, 200)

  const badLimit = fakeRes()
  await handleRequest(ctxWith(memory), ROUTE, get(`${ROUTE}/audit?limit=999`), badLimit)
  assert.equal(badLimit.out.status, 400)
  assert.equal(badLimit.out.body.error.code, 'AUDIT_QUERY_INVALID')

  const badCursor = fakeRes()
  await handleRequest(ctxWith(memory), ROUTE, get(`${ROUTE}/audit?cursor=x`), badCursor)
  assert.equal(badCursor.out.status, 400)
  assert.equal(badCursor.out.body.error.code, 'AUDIT_CURSOR_INVALID')

  const exported = fakeRes()
  await handleRequest(ctxWith(memory), ROUTE, get(`${ROUTE}/audit/export?session=s1&format=jsonl`), exported)
  assert.equal(exported.out.status, 200)
  assert.equal(typeof exported.out.body, 'string')
  assert.ok((exported.out.body as string).includes('"id":"s1:2"'))
})

test('面板 /changelog:解析随包 CHANGELOG，返回版本与更新/修复/完成条目', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-changelog-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    const res = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, get(`${ROUTE}/changelog`), res)
    assert.equal(res.out.status, 200)
    assert.equal(res.out.body.ok, true)
    const value = res.out.body.value
    assert.equal(typeof value.version, 'string')
    assert.ok(value.version.length > 0, '给出当前版本号')
    assert.ok(Array.isArray(value.releases) && value.releases.length > 1, '有多个版本')
    const latest = value.releases[0]
    assert.equal(latest.version, value.version, '第一个就是最新版')
    assert.ok(latest.title.length > 0, '带版本标题')
    assert.ok(latest.items.length > 0, '带更新条目')
    for (const item of latest.items) {
      assert.ok(['added', 'fixed', 'done'].includes(item.kind), '条目有合法分类')
      assert.ok(item.title.length > 0, '条目有标题')
    }
    // 0.58.0：列表口径不带整段原文（两百多 KB 不该每次开面板都传）
    assert.equal(latest.body, undefined, '列表口径不带 body')
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板 /changelog?full=1：带每个版本的整段原文，供「完整更新内容」弹窗用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-panel-changelog-full-'))
  const svc = new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true } })
  try {
    const res = fakeRes()
    await handleRequest(ctxWith(svc), ROUTE, get(`${ROUTE}/changelog?full=1`), res)
    assert.equal(res.out.status, 200)
    const value = res.out.body.value
    const latest = value.releases[0]
    assert.equal(typeof latest.body, 'string')
    assert.ok(latest.body.length > 0, '带整段原文')
    // 原文里含卡片摘要看不到的东西：子项 / 小节 / 正文段落至少有一类
    assert.ok(/^\s{2,}[-*]\s/m.test(latest.body) || latest.body.split('\n').length > 3, '原文保留多行结构')
    // 每个版本都有 body（弹窗可切任意版本）
    for (const release of value.releases) {
      assert.equal(typeof release.body, 'string', `${release.version} 带 body`)
    }
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
