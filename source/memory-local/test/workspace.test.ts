import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalMemoryService } from '../src/index.ts'
import { normalizeScopeInput } from '../src/scope.ts'
import { workspacePresence } from '../src/workspace.ts'
import { memorySaveTool } from '../../tool-memory/src/index.ts'
import { resolveInjectScopes } from '../../memory-inject/src/inject.ts'

const agent = (id: string, cwd = '/a') => ({ session: { id, header: { id, cwd } } })
const p = 'project:workspace:P'
const q = 'project:workspace:Q'
function fixture(t: TestContext) {
  const storeDir = mkdtempSync(join(tmpdir(), 'memory-project-'))
  const service = new LocalMemoryService({ storeDir })
  t.after(() => { service.flushSync(); rmSync(storeDir, { recursive: true, force: true }) })
  const owners = new Map([['s1', 'P'], ['s2', 'P'], ['s3', 'Q']])
  service.setWorkspaceRegistry(() => ({
    resolveBySession(sessionId) {
      const id = owners.get(sessionId)
      return id ? { id, defaultEnvironmentId: `env-${id}` } : undefined
    },
  }))
  return service
}

test('项目键按登记归属：换目录仍共享，同目录不串域，目录域需显式授权', async t => {
  const svc = fixture(t)
  const first = agent('s1'), next = agent('s2', '/b'), other = agent('s3')
  assert.equal(svc.resolveWriteScope(first, 'project'), p)
  assert.equal(svc.projectKeyFor(next), p)
  assert.equal(svc.projectKeyFor(other), q)
  const tool = memorySaveTool({ getService: () => svc })
  await tool.execute({ content: 'project P note', scope: 'project', description: 'test' }, { agent: first })
  assert.equal(svc.store.peek(p)?.records.size, 1)
  assert.deepEqual(resolveInjectScopes(svc, next, [], undefined), ['session:s2', p, 'global'])
  assert.deepEqual(resolveInjectScopes(svc, other, [], undefined), ['session:s3', q, 'global'])
  assert.deepEqual(svc.visibleKinds(other, p), [])
  assert.deepEqual(svc.visibleKinds(first, 'project:/a'), [])
  svc.setWorkspaceBindings(first, ['directory:/a', 'handbook'])
  assert.deepEqual(svc.workspaceBindings(next), ['project:/a', 'handbook'])
  assert.deepEqual(svc.workspaceBindings(other), [])
  svc.setSessionVisibility('s2', { level: 'absolute', scopes: [{ scope: p, write: false }] })
  assert.deepEqual(resolveInjectScopes(svc, next, ['handbook'], undefined), [p])
  await assert.rejects(svc.save({ scope: p, content: 'denied', kind: 'note', agent: next }), /只读|read.only|不可写|可写|写权限/i)
})

test('未登记的子会话沿父链解析，普通 fork、无注册表和旧宿主仍走目录', t => {
  const svc = fixture(t)
  svc.setSessionLookup(id => id === 'mid' ? { header: { origin: 'subagent', parentSession: 's1' } } : undefined)
  const child = { session: { header: { id: 'child', origin: 'subagent', parentSession: 'mid', cwd: '/b' } } }
  assert.deepEqual(svc.scopeRefs(child), { session: 'session:mid', project: p })
  child.session.header.origin = 'fork'
  assert.equal(svc.projectKeyFor(child), 'project:/b')
  svc.setWorkspaceRegistry(() => ({ resolveBySession: () => ({ id: 'P', path: '/a' }) }))
  assert.equal(svc.projectKeyFor(agent('s1')), 'project:/a')
  svc.setWorkspaceRegistry(() => undefined)
  assert.equal(svc.projectKeyFor(agent('s1')), 'project:/a')
})

test('工作区屏蔽跟随项目，目录别名不参与项目 ID 折叠', async t => {
  const svc = fixture(t)
  await svc.blockFromPanel(p, { level: 'workspace', scope: 'global' })
  assert.equal(svc.blocksFor(agent('s2', '/b')).length, 1)
  assert.equal(svc.blocksFor(agent('s3')).length, 0)
  assert.deepEqual(normalizeScopeInput('workspace:P'), { ok: true, kind: 'project', scope: p })
  for (const raw of ['workspace:', 'workspace:../x', 'directory:relative']) assert.equal(normalizeScopeInput(raw).ok, false)
  assert.equal(svc.scopeCatalog(agent('s1')).find(item => item.scope === p)?.origin, 'project')
})

test('归档按 ID 对账；旧路径检查全部目录；未知状态不能恢复 dormant', t => {
  const svc = fixture(t)
  const item = { id: 'Q', defaultEnvironmentId: 'env' }
  const registry = { list: () => [item], environments: { get: () => ({ resources: ['/a', '/b'].map(path => ({ kind: 'dir', path })) }) },
    resolveByPath: async () => { throw new Error('must not call') } }
  assert.equal(workspacePresence(registry, 'project:/b'), true)
  assert.equal(workspacePresence(registry, 'project:/missing'), false)
  assert.equal(workspacePresence({ list: () => [item] }, 'project:/b'), undefined)
  assert.equal(workspacePresence({ list: () => [{ path: '/a' }] }, 'project:/a'), true)
  svc.archiveScope(p, 'user')
  svc.setWorkspaceExistsLookup(scope => workspacePresence(registry, scope))
  svc.reconcileArchivedScopesNow(true)
  assert.equal(svc.archivedProjectScopes()[0]?.dormant, true)
  svc.setWorkspaceExistsLookup(() => undefined)
  svc.reconcileArchivedScopesNow(true)
  assert.equal(svc.archivedProjectScopes()[0]?.dormant, true)
  item.id = 'P'
  svc.setWorkspaceExistsLookup(scope => workspacePresence(registry, scope))
  assert.deepEqual(svc.reconcileArchivedScopesNow(true), [p])
})
