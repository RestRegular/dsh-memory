import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { scopeFileName } from '../src/store.ts'
import { LocalMemoryService } from '../src/index.ts'
import { migrate } from '../../../tools/migrate-workspaces.mjs'

const from = 'project:/repo'
const to = 'project:workspace:P'
const agent = { session: { header: { id: 's', cwd: '/repo' } } }
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'memory-migration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = join(root, 'old'), out = join(root, 'new'), workspace = join(root, 'workspace.json')
  mkdirSync(store)
  const env = (...paths: string[]) => ({ resources: paths.map(path => ({ kind: 'dir', path })) })
  writeFileSync(workspace, JSON.stringify({
    unit: { name: 'workspace', version: 3 },
    tables: {
      workspaces: { P: { defaultEnvironmentId: 'e1' }, Q: { defaultEnvironmentId: 'e2' } },
      environments: { e1: env('/repo', '/shared', '/extra'), e2: env('/shared') },
    },
  }))
  return { store, out, workspace }
}

test('离线迁移：预览不写盘，保留 ID、代次、权限、绑定、屏蔽、归档和向量', async t => {
  const { store, out, workspace } = setup(t)
  const service = new LocalMemoryService({ storeDir: store })
  service.describeScope(from, 'original scope', 'user')
  const rec = await service.save({ scope: from, name: 'demo', kind: 'note', content: from })
  await service.save({ scope: 'project:/shared', kind: 'note', content: 'shared' })
  service.setWorkspaceBindings(agent, ['project:/shared'])
  service.setSessionVisibility('s', { level: 'absolute', scopes: [{ scope: from, write: false }] })
  await service.blockFromPanel(from, { level: 'workspace', scope: from })
  service.store.peek(from)!.setVector(rec.id, new Float32Array([1]))
  service.archiveScope(from, 'user', from)
  service.flushSync()
  const generation = service.scopeMeta(from)?.generation
  assert.ok(generation)
  const vec = (root: string, key: string) => join(root, scopeFileName(key).slice(0, -6) + '.vec')
  assert.equal(existsSync(vec(store, from)), true)
  mkdirSync(join(store, 'grants'), { recursive: true })
  writeFileSync(join(store, 'grants/s.json'), JSON.stringify({ grants: [{ scope: from, scopeGeneration: generation, permissions: ['read'] }] }))
  writeFileSync(join(store, 'grants/s.cap.json'), JSON.stringify({ scopes: [{ scope: from, permissions: ['read'] }] }))
  writeFileSync(join(store, 'hooks.json'), JSON.stringify({ hooks: [{ scopes: [from], code: from }] }))
  const original = readFileSync(join(store, scopeFileName(from)))
  const preview = migrate({ store, workspace })
  assert.deepEqual(preview.mapping, { [from]: to })
  assert.deepEqual(preview.shared, [{ path: '/shared', ids: ['P', 'Q'] }])
  assert.ok(preview.dryRun && !existsSync(out))
  assert.throws(() => migrate({ store, workspace, out, only: ['Q'] }), /歧义/)
  migrate({ store, workspace, out })
  assert.deepEqual(readFileSync(join(store, scopeFileName(from))), original)
  assert.ok(!existsSync(join(out, scopeFileName(from))))
  assert.deepEqual(readFileSync(vec(out, to)), readFileSync(vec(store, from)))
  const get = (name: string) => JSON.parse(readFileSync(join(out, name), 'utf8'))
  assert.deepEqual(get('grants/s.json').grants, [{ scope: to, scopeGeneration: generation, permissions: ['read'] }])
  assert.deepEqual(get('grants/s.cap.json').scopes, [{ scope: to, permissions: ['read'] }])
  assert.deepEqual(get('hooks.json').hooks, [{ scopes: [to], code: from }])
  const copy = new LocalMemoryService({ storeDir: out })
  copy.setWorkspaceRegistry(() => ({ resolveBySession: () => ({ id: 'P', defaultEnvironmentId: 'e1' }) }))
  assert.equal(copy.store.peek(to)?.records.get(rec.id)?.content, from)
  assert.equal(copy.store.peek('project:/shared')?.records.size, 1)
  assert.equal(copy.scopeMeta(to)?.generation, generation)
  assert.equal(copy.scopeName(to), 'demo')
  assert.deepEqual(copy.workspaceBindings(agent), ['project:/shared'])
  assert.equal(copy.workspaceBlocks(to)[0]?.scope, to)
  assert.deepEqual(copy.sessionVisibility('s')?.scopes, [{ scope: to, write: false }])
  assert.equal(copy.isArchivedScope(to), true)
  assert.equal(copy.archivedProjectScopes()[0]?.note, from)
  copy.flushSync()
  assert.throws(() => migrate({ store, workspace, out }), /EEXIST/)
})

test('离线迁移：拒绝嵌套、活动锁与已有目标，不产生冲突副本', t => {
  const { store, workspace, out } = setup(t)
  assert.throws(() => migrate({ store, workspace, out: join(store, 'nested') }), /源库/)
  mkdirSync(join(store, 'projects'))
  writeFileSync(join(store, scopeFileName(to)), '')
  assert.throws(() => migrate({ store, workspace, out }), /目标已存在/)
  const locked = join(store, 'locked')
  mkdirSync(locked)
  writeFileSync(join(locked, 'active.lock'), '')
  assert.throws(() => migrate({ store: locked, workspace, out }), /停机/)
  assert.equal(existsSync(out), false)
})
