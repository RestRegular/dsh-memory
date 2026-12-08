import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalMemoryService } from '../src/index.ts'
import {
  defaultInjectSettings,
  mergeInjectSettings,
  normalizeInjectSettings,
} from '../src/inject-settings.ts'
import { BUILTIN_PROMPTS, DEFAULT_POLICY_PROMPT, LEGACY_PROMPTS, resolvePrompt } from '../src/inject-prompts.ts'

function fresh(dir, config = {}) {
  return new LocalMemoryService({ storeDir: dir, scopes: { global: true, project: true }, ...config })
}

test('normalizeInjectSettings: 默认值、越界夹紧、脏数据不炸', () => {
  assert.deepEqual(normalizeInjectSettings(undefined), defaultInjectSettings)
  assert.deepEqual(normalizeInjectSettings('nonsense'), defaultInjectSettings)
  const clamped = normalizeInjectSettings({
    recall: { topK: 999, tokenBudget: 1 },
    impression: { chars: 5 },
    rules: { maxItems: 0 },
  })
  assert.equal(clamped.recall.topK, 20)
  assert.equal(clamped.recall.tokenBudget, 50)
  assert.equal(clamped.impression.chars, 40)
  assert.equal(clamped.rules.maxItems, 1)
  // 规则变更提醒默认开:老 settings.json 没有这个字段时不能静默关掉
  assert.equal(clamped.rules.delta, true)
  assert.equal(normalizeInjectSettings({ rules: { delta: false } }).rules.delta, false)
})

test('0.47.0: 轮末提醒模式与回看次数默认/夹紧/脏数据回退', () => {
  assert.equal(defaultInjectSettings.turnEnd.mode, 'always')
  assert.equal(defaultInjectSettings.turnEnd.checkLastCalls, 5)
  // 老配置没有这两个字段时保持默认（固定提醒 + 5 次）。
  const legacy = normalizeInjectSettings({ turnEnd: { enabled: true } })
  assert.equal(legacy.turnEnd.mode, 'always')
  assert.equal(legacy.turnEnd.checkLastCalls, 5)
  // smart 模式与自定义次数生效。
  const smart = normalizeInjectSettings({ turnEnd: { mode: 'smart', checkLastCalls: 8 } })
  assert.equal(smart.turnEnd.mode, 'smart')
  assert.equal(smart.turnEnd.checkLastCalls, 8)
  // 非 smart 一律回 always；次数越界夹紧。
  assert.equal(normalizeInjectSettings({ turnEnd: { mode: 'garbage' } }).turnEnd.mode, 'always')
  assert.equal(normalizeInjectSettings({ turnEnd: { checkLastCalls: 0 } }).turnEnd.checkLastCalls, 1)
  assert.equal(normalizeInjectSettings({ turnEnd: { checkLastCalls: 999 } }).turnEnd.checkLastCalls, 50)
  assert.equal(normalizeInjectSettings({ turnEnd: { checkLastCalls: 'x' } }).turnEnd.checkLastCalls, 5)
})

test('normalizeInjectSettings: 老的扁平 inject 配置映射到 recall', () => {
  const settings = normalizeInjectSettings({ enabled: false, topK: 3, tokenBudget: 222 })
  assert.equal(settings.recall.enabled, false)
  assert.equal(settings.recall.topK, 3)
  assert.equal(settings.recall.tokenBudget, 222)
  // 摘要 / 规则等新开关保持默认
  assert.equal(settings.digest.enabled, defaultInjectSettings.digest.enabled)
  assert.equal(settings.rules.enabled, defaultInjectSettings.rules.enabled)
})

test('mergeInjectSettings: 只合并已知字段,其余保持原值', () => {
  const merged = mergeInjectSettings(defaultInjectSettings, {
    digest: { enabled: false },
    nope: { enabled: true },
  })
  assert.equal(merged.digest.enabled, false)
  assert.equal(merged.digest.topK, defaultInjectSettings.digest.topK)
  assert.equal(merged.recall.enabled, true)
  assert.equal(Object.hasOwn(merged, 'nope'), false)
})

test('0.60.0: 设置里的提示词默认留空(= 用内置默认),写入后原样保存', () => {
  // 0.60.0 的口径变更：设置里这些字段的**出厂值**是空串。空串 = 用内置默认，
  // 由注入路径的 resolvePrompt 折；设置层不再把默认文案铺进磁盘。
  const prompts = [
    defaultInjectSettings.recall.prompt,
    defaultInjectSettings.impression.prompt,
    defaultInjectSettings.digest.prompt,
    defaultInjectSettings.digest.hintPrompt,
    defaultInjectSettings.digest.hintFooter,
    defaultInjectSettings.policy.prompt,
    defaultInjectSettings.rules.prompt,
    defaultInjectSettings.rules.deltaPrompt,
    defaultInjectSettings.procedures.prompt,
    defaultInjectSettings.turnEnd.prompt,
    defaultInjectSettings.organize.prompt,
  ]
  for (const prompt of prompts) assert.equal(prompt, '', `设置里的提示词默认必须留空：${JSON.stringify(prompt)}`)

  // 内置默认文案本身当然非空 —— 否则「留空」就等于没注入。
  const builtin = [
    BUILTIN_PROMPTS.recall.prompt,
    BUILTIN_PROMPTS.impression.prompt,
    BUILTIN_PROMPTS.digest.prompt,
    BUILTIN_PROMPTS.digest.hintPrompt,
    BUILTIN_PROMPTS.digest.hintFooter,
    BUILTIN_PROMPTS.policy.prompt,
    BUILTIN_PROMPTS.rules.prompt,
    BUILTIN_PROMPTS.rules.deltaPrompt,
    BUILTIN_PROMPTS.procedures.prompt,
    BUILTIN_PROMPTS.turnEnd.prompt,
    BUILTIN_PROMPTS.organize.prompt,
  ]
  for (const prompt of builtin) assert.ok(prompt.trim().length > 0, `内置默认提示词不能为空：${JSON.stringify(prompt)}`)

  // 改了就生效（用户显式写的文本原样保留，不做 trim）。
  const custom = normalizeInjectSettings({
    recall: { prompt: '召回表头-自定义' },
    impression: { prompt: '印象表头-自定义' },
    digest: { prompt: '摘要表头-自定义', hintPrompt: '索引表头-自定义', hintFooter: '索引结尾-自定义' },
    policy: { prompt: '策略-自定义' },
    rules: { prompt: '规则表头-自定义', deltaPrompt: '增量表头-自定义' },
    procedures: { prompt: '流程表头-自定义' },
    turnEnd: { prompt: '提醒-自定义' },
  })
  assert.equal(custom.recall.prompt, '召回表头-自定义')
  assert.equal(custom.impression.prompt, '印象表头-自定义')
  assert.equal(custom.digest.prompt, '摘要表头-自定义')
  assert.equal(custom.digest.hintPrompt, '索引表头-自定义')
  assert.equal(custom.digest.hintFooter, '索引结尾-自定义')
  assert.equal(custom.policy.prompt, '策略-自定义')
  assert.equal(custom.rules.prompt, '规则表头-自定义')
  assert.equal(custom.rules.deltaPrompt, '增量表头-自定义')
  assert.equal(custom.procedures.prompt, '流程表头-自定义')
  assert.equal(custom.turnEnd.prompt, '提醒-自定义')

  // 留空 / 纯空白 / 非字符串一律落成空串（= 用内置默认）。
  // 注意这里**不再**折成默认文案：面板要能看出"这个字段还在吃默认值"。
  for (const dirty of ['', '   \n\t ', null, 42, {}, []]) {
    const blank = normalizeInjectSettings({
      recall: { prompt: dirty },
      impression: { prompt: dirty },
      digest: { prompt: dirty, hintPrompt: dirty, hintFooter: dirty },
      policy: { prompt: dirty },
      rules: { prompt: dirty, deltaPrompt: dirty },
      procedures: { prompt: dirty },
      turnEnd: { prompt: dirty },
      organize: { prompt: dirty },
    })
    assert.equal(blank.recall.prompt, '', `recall 应留空：${String(dirty)}`)
    assert.equal(blank.impression.prompt, '')
    assert.equal(blank.digest.prompt, '')
    assert.equal(blank.digest.hintPrompt, '')
    assert.equal(blank.digest.hintFooter, '')
    assert.equal(blank.policy.prompt, '')
    assert.equal(blank.rules.prompt, '')
    assert.equal(blank.rules.deltaPrompt, '')
    assert.equal(blank.procedures.prompt, '')
    assert.equal(blank.turnEnd.prompt, '')
    assert.equal(blank.organize.prompt, '')
  }

  // 注入时仍然回退内置默认 —— 清空文本框不能让某条通道静默失效。
  assert.equal(resolvePrompt(normalizeInjectSettings({ policy: { prompt: '' } }).policy.prompt, BUILTIN_PROMPTS.policy.prompt), DEFAULT_POLICY_PROMPT)
})

test('0.45.0: 提示词随 settings.json 落盘,重启后读回来;merge 只改传入的那条', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-settings-'))
  try {
    const svc = fresh(dir)
    svc.updateInjectSettings({ turnEnd: { enabled: true, prompt: '记一条再走。' }, rules: { prompt: '规则头' } })
    svc.flushSync()

    const reopened = fresh(dir)
    assert.equal(reopened.injectSettings().turnEnd.prompt, '记一条再走。')
    assert.equal(reopened.injectSettings().rules.prompt, '规则头')
    // 没传的通道仍是默认值。
    assert.equal(reopened.injectSettings().policy.prompt, defaultInjectSettings.policy.prompt)

    // 只改一条提示词不能把同组其它字段带回默认值。
    const merged = reopened.updateInjectSettings({ rules: { deltaPrompt: '增量头' } })
    assert.equal(merged.rules.prompt, '规则头')
    assert.equal(merged.rules.deltaPrompt, '增量头')
    assert.equal(merged.rules.enabled, defaultInjectSettings.rules.enabled)
    reopened.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('provider: updateInjectSettings 落盘,重启后读回来', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-settings-'))
  try {
    const svc = fresh(dir)
    const next = svc.updateInjectSettings({ impression: { enabled: false, chars: 88 }, turnEnd: { enabled: true } })
    assert.equal(next.impression.enabled, false)
    assert.equal(next.impression.chars, 88)
    assert.equal(next.turnEnd.enabled, true)
    assert.ok(existsSync(join(dir, 'settings.json')))
    const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    assert.equal(onDisk.impression.chars, 88)
    svc.flushSync()

    const reopened = fresh(dir)
    assert.equal(reopened.injectSettings().impression.enabled, false)
    assert.equal(reopened.injectSettings().impression.chars, 88)
    assert.equal(reopened.injectSettings().turnEnd.enabled, true)
    reopened.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('provider: listSync 只读已加载的 scope,按 kind 过滤', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-settings-'))
  try {
    const svc = fresh(dir)
    await svc.save({ scope: 'project:x', kind: 'rule', content: '规则甲' })
    await svc.save({ scope: 'project:x', kind: 'note', content: '普通记录' })
    await svc.save({ scope: 'global', kind: 'rule', content: '全局规则' })
    const rules = svc.listSync({ scopes: ['project:x', 'global'], kind: 'rule' })
    assert.deepEqual(rules.map((r) => r.content).sort(), ['全局规则', '规则甲'])
    assert.equal(svc.listSync({ scopes: ['project:x'], kind: 'note' }).length, 1)
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.60.0 迁移:老 settings.json 里恰好等于内置默认的提示词折回空串,自定义的不动', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-settings-'))
  try {
    // 模拟 0.45.0~0.59.x 落盘的样子：**当年那版**默认文案被铺进了 settings.json。
    // 特意用 LEGACY_PROMPTS 里的旧文案（不是今天的 BUILTIN_PROMPTS）—— 线上真实情况就是这样，
    // 只比对当前默认的话这些值会被当成"自定义"永远留在设置里。
    const legacyPolicy = LEGACY_PROMPTS.policy[0]!
    const legacyRecall = LEGACY_PROMPTS.recall[0]!
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      recall: { enabled: true, topK: 5, tokenBudget: 500, prompt: legacyRecall },
      policy: { enabled: true, prompt: legacyPolicy },
      rules: { enabled: true, prompt: '我自己写的规则表头' },
      turnEnd: { enabled: false, prompt: BUILTIN_PROMPTS.turnEnd.prompt },
      digest: { prompt: LEGACY_PROMPTS.digest[0]!, hintPrompt: BUILTIN_PROMPTS.digest.hintPrompt, hintFooter: '' },
    }), 'utf8')

    const svc = fresh(dir)
    const settings = svc.injectSettings()
    // 逐字节等于某代内置默认 → 折回空串（面板才会显示「留空 = 用内置默认」）。
    assert.equal(settings.recall.prompt, '')
    assert.equal(settings.policy.prompt, '')
    assert.equal(settings.turnEnd.prompt, '')
    assert.equal(settings.digest.prompt, '')
    assert.equal(settings.digest.hintPrompt, '')
    // 用户真改过的原样保留，迁移不能吃掉自定义内容。
    assert.equal(settings.rules.prompt, '我自己写的规则表头')
    // 注入路径照旧：空串折成内置默认。
    assert.equal(resolvePrompt(settings.recall.prompt, BUILTIN_PROMPTS.recall.prompt), BUILTIN_PROMPTS.recall.prompt)

    // 迁移是**一次性**的：迁完之后用户点「填入默认提示词」显式写进来的文案
    // （哪怕正好等于内置默认）必须原样保留，不能被下次启动当成"没写过"再抹掉。
    svc.updateInjectSettings({ recall: { prompt: BUILTIN_PROMPTS.recall.prompt } })
    svc.flushSync()
    const again = fresh(dir)
    assert.equal(again.injectSettings().recall.prompt, BUILTIN_PROMPTS.recall.prompt, '显式写入的默认文案要保留')
    assert.equal(again.injectSettings().policy.prompt, '', '已迁移的空串不会被迁移逻辑再动')
    again.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sidebar: 默认关闭,面板可把它打开', () => {
  assert.equal(normalizeInjectSettings(undefined).sidebar.enabled, false)
  const merged = mergeInjectSettings(defaultInjectSettings, { sidebar: { enabled: true } })
  assert.equal(merged.sidebar.enabled, true)
})

test('provider: listSync 默认退役 superseded 旧规则,includeSuperseded 可取回历史', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-supersede-'))
  try {
    const svc = fresh(dir)
    const old = await svc.save({ scope: 'project:x', kind: 'rule', content: '旧规则' })
    const next = await svc.save({ scope: 'project:x', kind: 'rule', content: '新规则', supersedes: old.id })
    assert.deepEqual(svc.supersededIds(['project:x']), [old.id])
    assert.deepEqual(svc.listSync({ scopes: ['project:x'], kind: 'rule' }).map((r) => r.content), ['新规则'])
    assert.deepEqual(
      svc.listSync({ scopes: ['project:x'], kind: 'rule', includeSuperseded: true }).map((r) => r.content).sort(),
      ['新规则', '旧规则'],
    )
    assert.equal(next.supersedes, old.id)
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('provider: injectAudit 由注入半边挂载后可查询,未挂载时为空', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-audit-'))
  try {
    const svc = fresh(dir)
    assert.deepEqual(svc.injectAudit(), [])
    svc.attachInjectAudit({ list: (sessionId?: string) => [{ sessionId: sessionId ?? 'all' }] })
    assert.deepEqual(svc.injectAudit('s1'), [{ sessionId: 's1' }])
    assert.equal((svc.injectAuditPage({ sessionId: 's1', limit: 2 }) as { total: number }).total, 1)
    assert.equal((svc.injectAuditStats() as { persistence: string }).persistence, 'memory')
    // 显式解绑：插件半边卸载后不能再读到旧 store。
    svc.attachInjectAudit(null)
    assert.deepEqual(svc.injectAudit(), [])
    svc.flushSync()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('provider: 类型化 audit sink 的 query/stats 直接透传,dispose 只调用一次', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-audit-v2-'))
  try {
    const svc = fresh(dir)
    let disposed = 0
    const page = { entries: [{ id: 'e1' }], total: 1, nextCursor: '1', stats: { capacity: 200 } }
    svc.attachInjectAudit({
      list: () => [],
      query: (query?: unknown) => ({ ...page, query }),
      stats: () => ({ entries: 1, capacity: 200, dropped: 0, writeErrors: 0, persistence: 'memory' }),
      dispose: () => { disposed += 1 },
    })
    const value = svc.injectAuditPage({ sessionId: 's1' }) as { total: number; query: unknown }
    assert.equal(value.total, 1)
    assert.deepEqual(value.query, { sessionId: 's1' })
    assert.equal((svc.injectAuditStats() as { capacity: number }).capacity, 200)
    svc.flushSync()
    assert.equal(disposed, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('provider: 0.9.5 的旧默认 digest 400 迁移到 800,显式 hintBudget 的配置不动', () => {
  const oldDir = mkdtempSync(join(tmpdir(), 'dsh-memory-migrate-'))
  const explicitDir = mkdtempSync(join(tmpdir(), 'dsh-memory-migrate-'))
  try {
    writeFileSync(join(oldDir, 'settings.json'), JSON.stringify({ digest: { enabled: true, topK: 8, tokenBudget: 400 } }))
    const oldSvc = fresh(oldDir)
    assert.equal(oldSvc.injectSettings().digest.tokenBudget, 800)
    assert.equal(oldSvc.injectSettings().digest.hintBudget, 160)
    oldSvc.flushSync()

    writeFileSync(join(explicitDir, 'settings.json'), JSON.stringify({ digest: { enabled: true, topK: 8, tokenBudget: 400, hintBudget: 80 } }))
    const explicitSvc = fresh(explicitDir)
    assert.equal(explicitSvc.injectSettings().digest.tokenBudget, 400)
    assert.equal(explicitSvc.injectSettings().digest.hintBudget, 80)
    explicitSvc.flushSync()
  } finally {
    rmSync(oldDir, { recursive: true, force: true })
    rmSync(explicitDir, { recursive: true, force: true })
  }
})

test('autoRecall: 默认标签覆盖多个域,自定义标签可增删去重', () => {
  const defaults = normalizeInjectSettings(undefined)
  assert.equal(defaults.autoRecall.enabled, true)
  assert.equal(defaults.autoRecall.useToolDescription, true)
  assert.equal(defaults.autoRecall.useMemoryTags, true)
  assert.ok(defaults.autoRecall.tags.length >= 20)
  for (const tag of ['release', 'deploy', 'database', 'migration', 'credentials', 'delete', '发布', '部署']) {
    assert.ok(defaults.autoRecall.tags.includes(tag), `默认标签缺少 ${tag}`)
  }

  const custom = normalizeInjectSettings({
    autoRecall: {
      enabled: false,
      useToolDescription: false,
      useMemoryTags: false,
      maxQueryChars: 9999,
      tags: ['release', 'Release', ' custom ', '', 42, 'custom'],
    },
  })
  assert.equal(custom.autoRecall.enabled, false)
  assert.equal(custom.autoRecall.useToolDescription, false)
  assert.equal(custom.autoRecall.useMemoryTags, false)
  assert.equal(custom.autoRecall.maxQueryChars, 500)
  assert.deepEqual(custom.autoRecall.tags, ['release', 'custom'])

  const empty = normalizeInjectSettings({ autoRecall: { tags: [] } })
  assert.deepEqual(empty.autoRecall.tags, [], '显式空额外标签;仍会使用记忆库标签/failure 召回')
})
