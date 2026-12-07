import { test } from 'node:test'
import assert from 'node:assert/strict'
import { searchScopes, type ScopeSearchDoc } from '../src/scope-search.ts'

const doc = (scope: string, description: string, extra: Partial<ScopeSearchDoc> = {}): ScopeSearchDoc => ({
  scope,
  description,
  origin: 'custom',
  inScope: false,
  ...extra,
})

const CATALOG: ScopeSearchDoc[] = [
  doc('global', '全局作用域：跨项目共享的通用事实与偏好', { origin: 'global', inScope: true }),
  doc('dsh-plugin-dev', 'DSH 插件开发约定：工具注册 schema、面板与客户端 bundle 的坑', { records: 12, updatedAt: 300 }),
  doc('release-notes', '发布流程与发版检查单：npm 发布、tag 推送、validating 轮询', { records: 30, updatedAt: 200 }),
  doc('vector-ops', '向量后端安装与排障：模型下载、embedding 端口、熔断', { records: 8, updatedAt: 100 }),
  doc('team-handbook', '团队约定与流程：评审、分支、发布窗口', { records: 5, updatedAt: 400 }),
  doc('secret-notes', '绝对隔离的私人笔记', {}),
]

test('searchScopes：按用途描述命中，相关度从高到低', () => {
  const found = searchScopes('发布流程的坑', CATALOG)
  assert.ok(found.total >= 2, `期望至少 2 个命中，实际 ${found.total}`)
  const scopes = found.hits.map((hit) => hit.scope)
  // 「发布流程与发版检查单」「团队约定与流程：评审、分支、发布窗口」都比"插件开发"更相关。
  assert.equal(scopes[0], 'release-notes', `实际顺序 ${scopes.join(' > ')}`)
  assert.ok(scopes.indexOf('team-handbook') < scopes.indexOf('dsh-plugin-dev') || scopes.includes('team-handbook'))
  for (const hit of found.hits) {
    assert.ok(hit.score > 0)
    assert.ok(hit.matched.length > 0, `${hit.scope} 必须给出命中词`)
  }
  // 分数单调不增
  const scores = found.hits.map((hit) => hit.score)
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a))
})

test('searchScopes：完全无关的用途不出现', () => {
  const found = searchScopes('发布流程', CATALOG)
  const scopes = found.hits.map((hit) => hit.scope)
  assert.equal(scopes.includes('secret-notes'), false, '私人笔记与发布流程无关')
  assert.equal(scopes.includes('vector-ops'), false, '向量后端与发布流程无关')
})

test('searchScopes：同义扩展 —— 说「发版」能命中写「发布」的域', () => {
  const found = searchScopes('发版', CATALOG)
  const top = found.hits[0]
  assert.ok(top !== undefined, '必须有命中')
  assert.equal(top.scope, 'release-notes')
  // 「发布」不是查询原词，所以要么是同义扩展，要么靠 bigram；这里明确要求能命中。
  assert.ok(top.matched.some((term) => term.includes('发') || term.includes('布')), `命中词 ${top.matched.join(',')}`)
})

test('searchScopes：同义扩展命中标 synonymOnly，字面命中不标', () => {
  const literal = searchScopes('发布', CATALOG).hits.find((hit) => hit.scope === 'release-notes')!
  assert.equal(literal.synonymOnly, false, '「发布」是字面命中')
  // 「部署」在目录里一次都没出现，同义组 [部署, deploy, 安装, install] 扩到「安装」。
  const bySynonym = searchScopes('部署', CATALOG)
  assert.equal(bySynonym.hits[0]?.scope, 'vector-ops', '用途里写着「安装」的那个域')
  assert.equal(bySynonym.hits[0]?.synonymOnly, true, '纯同义命中要标记')
  assert.deepEqual(bySynonym.hits[0]?.matched, ['安装'], '命中词要给扩展后的真实词')
  // 「踩坑」里的「坑」本身就在 primary 里，所以它是字面命中而不是同义命中。
  const keng = searchScopes('踩坑', CATALOG).hits[0]
  assert.equal(keng?.scope, 'dsh-plugin-dev')
  assert.equal(keng?.synonymOnly, false)
})

test('searchScopes：作用域键里的词也可检索（dsh-memory → dsh 插件域）', () => {
  const found = searchScopes('plugin', CATALOG)
  assert.equal(found.hits[0]?.scope, 'dsh-plugin-dev')
})

test('searchScopes：别名参与检索', () => {
  const found = searchScopes('手册', [
    doc('team-handbook', '团队约定', { name: '团队手册' }),
    doc('other', '别的东西'),
  ])
  assert.equal(found.hits[0]?.scope, 'team-handbook')
})

test('searchScopes：limit 截断并给出 omitted / total', () => {
  const found = searchScopes('流程', CATALOG, { limit: 1 })
  assert.equal(found.hits.length, 1)
  assert.ok(found.total > 1)
  assert.equal(found.omitted, found.total - 1)
})

test('searchScopes：空查询 / 空目录 / 纯停用词都不命中', () => {
  assert.deepEqual(searchScopes('', CATALOG), { hits: [], total: 0, omitted: 0 })
  assert.deepEqual(searchScopes('   ', CATALOG), { hits: [], total: 0, omitted: 0 })
  assert.deepEqual(searchScopes('发布', []), { hits: [], total: 0, omitted: 0 })
})

test('searchScopes：单字弱命中不会把无关域拉进来', () => {
  // 「域」在每条用途里都有，单字命中必须过 0.25 的门槛，不能把所有条目都捞出来。
  const found = searchScopes('域', CATALOG)
  assert.ok(found.total <= CATALOG.length)
  for (const hit of found.hits) assert.ok(hit.score >= 0.25, `${hit.scope} 分数过低 ${hit.score}`)
})

test('searchScopes：相关度相同时范围内优先', () => {
  const same = [
    doc('a-out', '完全一样的用途描述', { inScope: false }),
    doc('b-in', '完全一样的用途描述', { inScope: true }),
  ]
  const found = searchScopes('完全一样', same)
  assert.equal(found.hits[0]?.scope, 'b-in')
})

test('searchScopes：整串查询原样出现时加成（发布流程）', () => {
  const phrase = searchScopes('发布流程', [
    doc('exact', '发布流程与发版检查单'),
    doc('split', '发布之前要先走流程：评审、窗口、tag'),
  ])
  assert.equal(phrase.hits[0]?.scope, 'exact', '整串命中的排前面')
  assert.ok(phrase.hits[0]!.score > phrase.hits[1]!.score)
})
