import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalMemoryService } from '../src/index.ts'

/** 每个用例一个独立 storeDir：作用域元数据是落盘状态，不能互相污染。 */
function makeService(config: Record<string, unknown> = {}): {
  svc: LocalMemoryService
  dir: string
  done(): void
} {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-scope-meta-'))
  const svc = new LocalMemoryService({ storeDir: dir, ...config })
  return {
    svc,
    dir,
    done: () => {
      try { svc.flushSync() } catch { /* 已 flush */ }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const agent = (id = 's1', cwd = 'D:/w') => ({ session: { header: { id, cwd } } })

test('新建自定义作用域：Agent 必须给用途，初始化写入初始事实与初始规则', async () => {
  const { svc, done } = makeService()
  try {
    const a = agent()
    await assert.rejects(
      svc.save({ scope: 'handbook', content: '本作用域用于测试', agent: a, visibilityApproved: true } as never),
      (error: Error & { code?: string }) => error.code === 'SCOPE_DESCRIPTION_REQUIRED',
    )

    const record = await svc.save({
      scope: 'handbook',
      content: '本作用域用于测试',
      kind: 'fact',
      scopeDescription: '测试用作用域',
      scopeRule: '只记录与测试有关的内容',
      agent: a,
      visibilityApproved: true,
    } as never)
    assert.equal((record as { initial?: boolean }).initial, true, '初始事实带 initial 标记')

    const meta = svc.scopeMeta('handbook')
    assert.equal(meta?.description, '测试用作用域')
    assert.equal(meta?.status, 'ready')
    assert.equal(meta?.origin, 'custom')
    assert.match(meta?.generation ?? '', /^[0-9a-f-]{36}$/)

    const records = svc.listSync({ scopes: ['handbook'] })
    const rule = records.find((item) => item.kind === 'rule')
    assert.ok(rule, '初始规则也被写入')
    assert.equal((rule as { initial?: boolean }).initial, true)
    assert.match(rule!.content, /只记录与测试有关的内容/)
  } finally {
    done()
  }
})

test('已有作用域带 scopeDescription = 更新用途，不写初始记忆', async () => {
  const { svc, done } = makeService()
  try {
    const a = agent()
    await svc.save({
      scope: 'handbook', content: '第一条', kind: 'fact',
      scopeDescription: '旧用途', agent: a, visibilityApproved: true,
    } as never)
    const second = await svc.save({
      scope: 'handbook', content: '第二条', kind: 'note',
      scopeDescription: '新用途', agent: a, visibilityApproved: true,
    } as never)
    assert.equal((second as { initial?: boolean }).initial, undefined, '普通写入不带 initial')
    assert.equal(svc.scopeMeta('handbook')?.description, '新用途')
    assert.equal(svc.listSync({ scopes: ['handbook'] }).filter((item) => item.kind === 'rule').length, 0, '不重复写规则')
  } finally {
    done()
  }
})

test('目录：范围外可发现但不可读；absolute 下可发现但不可申请且无正文', async () => {
  const { svc, done } = makeService()
  try {
    const a = agent()
    await svc.save({
      scope: 'handbook', content: '一条内容', kind: 'fact',
      scopeDescription: '测试用作用域', agent: a, visibilityApproved: true,
    } as never)

    let items = svc.scopeCatalog(a)
    const handbook = items.find((item) => item.scope === 'handbook')
    assert.ok(handbook, '范围外作用域也出现在目录里')
    assert.equal(handbook!.description, '测试用作用域')
    assert.equal(handbook!.inScope, false)
    assert.equal(handbook!.readable, false)
    assert.equal(handbook!.canRequestRead, true, '普通限制下可申请')
    assert.equal(handbook!.records, undefined, '范围外不泄露记录数')
    assert.equal(handbook!.accessStatus, 'restricted')

    const global = items.find((item) => item.scope === 'global')
    assert.ok(global)
    assert.equal(global!.inScope, true)
    assert.equal(global!.readable, true)

    svc.setSessionVisibility('s1', { level: 'absolute', scopes: [{ scope: 'global' }] })
    items = svc.scopeCatalog(a)
    const isolated = items.find((item) => item.scope === 'handbook')
    assert.ok(isolated, 'absolute 下名字/用途仍可发现')
    assert.equal(isolated!.readable, false)
    assert.equal(isolated!.writable, false)
    assert.equal(isolated!.canRequestRead, false, 'absolute 没有任何审批放行路径')
    assert.equal(isolated!.canRequestWrite, false)
  } finally {
    done()
  }
})

test('删除最后一条记忆不删除作用域元数据，目录仍能看到它', async () => {
  const { svc, done } = makeService()
  try {
    const a = agent()
    await svc.save({
      scope: 'handbook', content: '会被删掉的内容', kind: 'fact',
      scopeDescription: '留着的作用域', agent: a, visibilityApproved: true,
    } as never)
    await svc.forget({ scope: 'handbook', query: '会被删掉的内容' })
    // 让作用域落进可见范围，才能看到“记录数为 0”而不是范围外的 undefined。
    svc.setSessionVisibility('s1', { level: 'normal', scopes: [{ scope: 'global' }, { scope: 'handbook' }] })
    const items = svc.scopeCatalog(a)
    const handbook = items.find((item) => item.scope === 'handbook')
    assert.ok(handbook, '记录删光后作用域仍在目录里')
    assert.equal(handbook!.description, '留着的作用域')
    assert.equal(handbook!.records, 0)
  } finally {
    done()
  }
})

test('0.27.0 默认描述：scope-meta 没写用途时，目录按作用域类型给一句话说明', async () => {
  const { svc, done } = makeService()
  try {
    const a = agent('s1', 'D:/w')
    const items = svc.scopeCatalog(a)
    const globalItem = items.find((item) => item.scope === 'global')
    assert.ok(globalItem?.description?.includes('跨项目共享'), 'global 有默认描述')
    const project = items.find((item) => item.scope.startsWith('project:'))
    assert.ok(project?.description?.includes('绑定当前工作区'), 'project 有默认描述')
    const session = items.find((item) => item.scope === 'session:s1')
    assert.ok(session?.description?.includes('仅本会话可见'), 'session 有默认描述')

    // Agent 写过的 description 永远优先于默认描述。
    await svc.save({
      scope: 'handbook', content: '内容', kind: 'fact',
      scopeDescription: '手写用途', agent: a, visibilityApproved: true,
    } as never)
    const after = svc.scopeCatalog(a)
    assert.equal(after.find((item) => item.scope === 'handbook')!.description, '手写用途')
    assert.ok(after.find((item) => item.scope === 'global')!.description!.includes('跨项目共享'), '默认描述不落盘,不影响 meta')
  } finally {
    done()
  }
})

test('0.59.0 descriptionSource：模板文案标 default，人写的用途标 custom', async () => {
  const { svc, done } = makeService()
  try {
    const a = agent('s1', 'D:/w')
    // 系统自动建的会话作用域会把默认描述**原样写进** scope-meta（createdBy: system）——
    // 只看空串不够，这一句在几百个 session 域里逐字相同。
    const catalog = svc.scopeCatalog(a)
    for (const item of catalog) {
      const meta = svc.scopeMeta(item.scope)
      if (meta === undefined) {
        assert.equal(item.descriptionSource, 'default', `${item.scope} 没有元数据 = 默认描述`)
        continue
      }
      assert.equal(
        item.descriptionSource,
        meta.createdBy === 'system' ? 'default' : 'custom',
        `${item.scope} 的 descriptionSource 与 createdBy 不一致`,
      )
    }
    // 人写的用途一律 custom；清空后回退 default。
    await svc.save({
      scope: 'handbook', content: '内容', kind: 'fact',
      scopeDescription: '手写用途', agent: a, visibilityApproved: true,
    } as never)
    assert.equal(svc.scopeCatalog(a).find((item) => item.scope === 'handbook')!.descriptionSource, 'custom')
    svc.describeScope('handbook', '', 's1')
    const cleared = svc.scopeCatalog(a).find((item) => item.scope === 'handbook')!
    assert.equal(cleared.descriptionSource, 'default')
    assert.ok(cleared.description!.includes('按名字聚合'), '清空后回退到类型默认描述')
  } finally {
    done()
  }
})

test('关闭自定义作用域：目录里不出现自定义条目；元数据文件保留', async () => {
  const first = makeService()
  try {
    await first.svc.save({
      scope: 'handbook', content: '内容', kind: 'fact',
      scopeDescription: '测试作用域', agent: agent(), visibilityApproved: true,
    } as never)
    first.svc.flushSync()

    const svc = new LocalMemoryService({
      storeDir: first.dir,
      scopes: { global: true, project: true, session: true, custom: { enabled: false } },
    })
    const items = svc.scopeCatalog(agent())
    assert.equal(items.some((item) => item.scope === 'handbook'), false, '关闭后不展示名字/用途')
    assert.ok(svc.scopeMeta('handbook') !== undefined, '元数据本身没有被删除')
  } finally {
    first.done()
  }
})

test('initial 正文：normal 下随目录可见，absolute 下不返回', async () => {
  const { svc, done } = makeService()
  try {
    const a = agent()
    await svc.save({
      scope: 'handbook', content: '本作用域用于团队约定', kind: 'fact',
      scopeDescription: '团队约定与流程', scopeRule: '只记录团队协作相关内容',
      agent: a, visibilityApproved: true,
    } as never)

    let items = svc.scopeCatalog(a)
    const normal = items.find((item) => item.scope === 'handbook')!
    assert.equal(normal.initialRecords?.length, 2, 'normal 下 initial fact + rule 正文可见')
    assert.deepEqual(normal.initialRecords?.map((record) => record.kind).sort(), ['fact', 'rule'])
    assert.ok(normal.initialRecords?.some((record) => record.content.includes('团队约定')))

    svc.setSessionVisibility('s1', { level: 'absolute', scopes: [{ scope: 'global' }] })
    items = svc.scopeCatalog(a)
    const absolute = items.find((item) => item.scope === 'handbook')!
    assert.equal(absolute.description, '团队约定与流程', 'absolute 下用途仍可发现')
    assert.equal(absolute.initialRecords, undefined, 'absolute 下 initial 正文也不返回')
  } finally {
    done()
  }
})

test('describeScope：更新用途；空白描述 = 清空（保留元数据与 generation，目录回退默认描述）', () => {
  const { svc, done } = makeService()
  try {
    svc.describeScope('handbook', '手工补写的用途', 'user')
    assert.equal(svc.scopeMeta('handbook')?.description, '手工补写的用途')
    assert.equal(svc.scopeMeta('handbook')?.origin, 'custom')
    const generation = svc.scopeMeta('handbook')?.generation
    const createdAt = svc.scopeMeta('handbook')?.createdAt

    const cleared = svc.describeScope('handbook', '   ', 'user')
    assert.equal(cleared.description, '', '空白描述按清空处理')
    assert.equal(svc.scopeMeta('handbook')?.generation, generation, '清空不能换 generation（否则会话授权全失效）')
    assert.equal(svc.scopeMeta('handbook')?.createdAt, createdAt, 'createdAt 保留')
    const entry = svc.scopeCatalog(agent()).find((item) => item.scope === 'handbook')!
    assert.match(entry.description ?? '', /自定义作用域/, '清空后目录回退到按类型的默认描述')
  } finally {
    done()
  }
})

test('renameScope：设置 / 移除别名，重名与非法名明确报错，global / session 不支持', () => {
  const { svc, done } = makeService()
  try {
    svc.setProjectScope('project:D:/w')
    // Windows 上 project 键会被规范成反斜杠：从 provider 解析出的键出发，别写死写法。
    const projectKey = svc.resolveReadScopes(agent()).find((scope) => scope.startsWith('project:'))!
    assert.deepEqual(svc.renameScope(projectKey, 'dsh-memory'), { scope: projectKey, name: 'dsh-memory' })
    assert.equal(svc.scopeName(projectKey), 'dsh-memory')
    // 目录行用别名做显示名（带类型前缀），键不变。
    const project = svc.scopeCatalog(agent()).find((item) => item.scope === projectKey)!
    assert.equal(project.name, 'dsh-memory')
    // 别名可以直接当作用域键用（读路径的历史行为）。
    assert.equal(svc.scopeKeyForName('dsh-memory'), projectKey)

    // 自定义作用域也能起别名（只是显示名，键仍是裸名）。
    svc.renameScope('handbook', '工作手册')
    assert.equal(svc.scopeName('handbook'), '工作手册')
    assert.equal(svc.scopeKeyForName('工作手册'), 'handbook')

    // 同一个名字不能被两个作用域抢。
    assert.throws(
      () => svc.renameScope('notes', '工作手册'),
      (error: Error & { code?: string }) => error.code === 'SCOPE_NAME_TAKEN',
    )
    // 非法名字（路径分隔符 / 冒号）沿用作用域名规则。
    assert.throws(
      () => svc.renameScope('notes', 'a/b'),
      (error: Error & { code?: string }) => error.code === 'SCOPE_NAME_INVALID',
    )
    // global / session 的显示名跟随类型与会话 id，不接受别名。
    for (const scope of ['global', 'session:s1']) {
      assert.throws(
        () => svc.renameScope(scope, 'whatever'),
        (error: Error & { code?: string }) => error.code === 'SCOPE_NAME_UNSUPPORTED',
      )
    }

    // 空串 = 移除别名，显示名回退到键本身。
    assert.deepEqual(svc.renameScope(projectKey, ''), { scope: projectKey })
    assert.equal(svc.scopeName(projectKey), undefined)
    assert.equal(svc.scopeKeyForName('dsh-memory'), undefined)
    assert.deepEqual(svc.renameScope('handbook', undefined), { scope: 'handbook' }, 'undefined 也是移除，幂等')
  } finally {
    done()
  }
})

test('initial 标记可被 memory_get 读取，并在导出/导入后保留', async () => {
  const { svc, done } = makeService()
  try {
    const a = agent()
    const record = await svc.save({
      scope: 'handbook', content: '本作用域用于测试', kind: 'fact',
      scopeDescription: '测试用作用域', agent: a, visibilityApproved: true,
    } as never)

    const { memoryGetTool } = await import('../../tool-memory/src/index.ts')
    const get = memoryGetTool({ getService: () => svc as never })
    // level=none 让这条记录在工具层不被可见域挡住（这里只验证 initial 字段契约）。
    svc.setSessionVisibility('s1', { level: 'none', scopes: [{ scope: 'global' }] })
    const got = await get.execute({ ids: [record.id], fields: ['content', 'initial'] }, { agent: a })
    assert.equal(got.records[0]?.initial, true)

    const exported = svc.exportAll()
    assert.equal(exported.records[0]?.initial, true, '导出保留 initial')

    const target = makeService()
    try {
      await target.svc.importRecords(exported)
      const imported = target.svc.listSync({ scopes: ['handbook'] })
      assert.equal(imported.length, 1)
      assert.equal((imported[0] as { initial?: boolean }).initial, true, '导入保留 initial')
    } finally {
      target.done()
    }
  } finally {
    done()
  }
})

// ------------------------------------------------------- 0.55.0 别名 vs 真实作用域键

test('别名不能占用已有的自定义作用域键（SCOPE_NAME_TAKEN）', async () => {
  const { svc, done } = makeService()
  try {
    const a = agent()
    // 先建一个自定义作用域 dsh-plugin-dev
    await svc.save({
      scope: 'dsh-plugin-dev', content: '自定义域的记录', kind: 'fact',
      scopeDescription: '插件开发域', agent: a, visibilityApproved: true,
    } as never)
    svc.setProjectScope('project:D:/powerup')
    const projectKey = svc.resolveReadScopes(a).find((scope) => scope.startsWith('project:'))!

    // 项目作用域想抢同一个名字 → 拒绝，且不能落盘
    assert.throws(
      () => svc.renameScope(projectKey, 'dsh-plugin-dev'),
      (error: Error & { code?: string }) => error.code === 'SCOPE_NAME_TAKEN',
    )
    assert.equal(svc.scopeName(projectKey), undefined, '失败的 claim 不留下别名')

    // 自定义域仍然解析到它自己，记录还在
    assert.equal(svc.scopeKeyForName('dsh-plugin-dev'), 'dsh-plugin-dev')
    assert.equal(svc.listSync({ scopes: ['dsh-plugin-dev'] }).length, 1)
  } finally {
    done()
  }
})

test('历史数据里别名与自定义键同名时，真实作用域键优先', async () => {
  const { svc, done } = makeService()
  const a = agent()
  try {
    await svc.save({
      scope: 'notes', content: '自定义域的记录', kind: 'fact',
      scopeDescription: '笔记域', agent: a, visibilityApproved: true,
    } as never)
    svc.setProjectScope('project:D:/proj')
    const projectKey = svc.resolveReadScopes(a).find((scope) => scope.startsWith('project:'))!
    await svc.save({ scope: projectKey, content: '项目域的记录', kind: 'fact' } as never)

    // 模拟 0.55.0 之前的脏数据：直接往别名文件里塞一条撞名的别名
    const svcAny = svc as unknown as { names: { map: Record<string, { name: string; updatedAt: number }>; persist(): void } }
    svcAny.names.map[projectKey] = { name: 'notes', updatedAt: Date.now() }
    svcAny.names.persist()

    // 解析必须落在真实的自定义域上，而不是被别名劫持到项目域
    assert.equal(svc.scopeKeyForName('notes'), 'notes')
    assert.equal(svc.scopeName(projectKey), 'notes', '别名本身仍可读（只是不再参与解析）')
    const records = svc.listSync({ scopes: ['notes'] })
    assert.equal(records.length, 1)
    assert.equal(records[0]!.content, '自定义域的记录')
  } finally {
    done()
  }
})
