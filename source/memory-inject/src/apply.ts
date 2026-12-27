/**
 * Cordis wiring for dsh-memory-inject. Loaded only inside DSH.
 *
 * 注入分四层,全部可以在面板「记忆 → 设置」里单独开关:
 *  1. recall     —— 每轮按查询召回(可有可无;内容没变就不重复注入)
 *  2. digest     —— 会话第一步给一次"已有记忆"的摘要 + 截断标签索引
 *  3. policy     —— 系统提示里的「记忆使用策略」常驻段
 *  4. rules      —— 系统提示里的「硬性规则」段(kind='rule' 的记忆)
 * 另有 rulesDelta —— 旧会话在下一轮补一条新增/变更的规则(0.9.0;随 rules 开关)
 * 另有 turnEnd —— 轮末提醒(下一轮开头提示"上一轮若有结论就记一条"),默认关。
 *
 * 0.9.6 起多了两条可验证的路径:
 *   - digest 的正文/标签/省略统计会写进 `InjectAuditStore`;
 *   - `session/event` 的 tool/call、tool/result、compaction 事件会生成行为信号,
 *     在下一个 pre-step 做一次增量自动召回(已注入正文按会话 + 记忆 id/版本去重)。
 *
 * Message construction MUST go through createUserMessage: the loop reads
 * `decision.kind` and downstream consumers read `message.source.kind`, so a
 * hand-rolled `{ role, content }` object aborts the turn with
 * "Cannot read properties of undefined (reading 'kind')" (incident 2026-10-10).
 *
 * Memory is an OPTIONAL dependency (ctx.get) by design — this plugin must not
 * sit PENDING when no provider is loaded; it just stays passive.
 */
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { MemoryRecord } from 'dsh-memory'
import { join } from 'node:path'
import {
  MemoryDigester,
  MemoryInjector,
  autoRecallScopes,
  hasRecallMessage,
  normalizeExtraScopes,
  pickQueryText,
  resolveInjectScopes,
  sessionIdOf,
  type InjectConfig,
  type InjectMemoryService,
  type RecallRenderOptions,
  type SessionRegistry,
} from './inject.ts'
import { renderDigest, type DigestStats } from './digest.ts'
import { renderProcedureIndex } from './procedures.ts'
import { renderRules, type RulesRender } from './rules.ts'
import { RulesDeltaInjector } from './rules-delta.ts'
import { POLICY_TEXT } from './policy.ts'
import { InjectionState } from './state.ts'
import { createSessionStateStore } from './session-state-store.ts'
import {
  InjectAuditStore,
  auditBudget,
  hashAuditText,
  sanitizeAuditTags,
  sanitizeAuditText,
  type AuditChannel,
  type AuditDraft,
  type AuditSink,
} from './audit.ts'
import {
  BehaviorSignalStore,
  assistantVisibleText,
  commandText,
  detectPhase,
  failureSignal,
  goalText,
  highRiskSignal,
  memoryGetRequestsContent,
  memoryGetResultIds,
  memorySaveResultIds,
  textTagSignal,
  todoText,
  toolCallDescription,
  toolResultFailure,
  type BehaviorSignal,
} from './signals.ts'
import { normalizeInjectSettings, type InjectSettings } from '../../memory-local/src/inject-settings.ts'
import { DEFAULT_TURN_END_PROMPT, markAutoInjected, resolvePrompt } from '../../memory-local/src/inject-prompts.ts'
import { canonicalWorkspacePath } from '../../memory-local/src/scope.ts'

export interface MemoryInjectConfig {
  enabled?: boolean
  tokenBudget?: number
  topK?: number
  extraScopes?: string[]
  /** @deprecated 用 provider 的项目键(默认 project:<会话 cwd>);保留仅为兼容旧配置。 */
  projectScope?: string
  /**
   * 会话级去重状态的持久化。
   * 默认写到 `<会话 cwd>/.dsh/dsh-memory/sessions/<session>.jsonl`。
   */
  sessionState?: {
    enabled?: boolean
    /** 覆盖本插件在工作区的根目录(测试/自定义);默认 `<cwd>/.dsh/dsh-memory`。 */
    dir?: string
    /** 合并写窗口(毫秒),默认 250。 */
    debounceMs?: number
    /** 会话状态文件保留天数,默认 30。 */
    maxAgeDays?: number
    /** 单工作区最多保留的会话状态文件数,默认 1000。 */
    maxFiles?: number
  }
}

/** provider 在注入侧能提供的那部分能力(多余的方法都用可选判断)。 */
interface MemoryWithInject extends InjectMemoryService {
  listSync?(input: { scopes?: string[]; kind?: string; limit?: number; includeSuperseded?: boolean; agent?: unknown }): MemoryRecord[]
  injectSettings?(): InjectSettings
  attachInjectAudit?(sink: AuditSink | null): void
  detachInjectAudit?(sink?: unknown): void
  /** 等待注入的可见域变更通知;取走即删除。 */
  takeVisibilityNotice?(agent: unknown): { config: VisibilityNoticeConfig | null } | undefined
  /** 等待注入的权限变更通知（0.25.0）；取走即删除。 */
  takePermissionNotice?(agent: unknown): {
    changes?: Array<{ event?: string; scope?: string; permissions?: string[] }>
    grants?: Array<{ scope?: string; permissions?: string[] }>
  } | undefined
  /** 当前生效的可见策略（0.25.0：授权变更时交代边界）。 */
  visibilityPolicy?(agent: unknown): { level?: string; scopes?: Array<{ scope?: string; kinds?: string[] }> } | undefined
  /**
   * 注入前解析钩子（0.35.0）：按 before-inject 脚本改写正文 / 丢弃整条。
   * 老 provider 没有这个方法时，注入链路原样使用记录（不做任何改写）。
   */
  parseForInject?(records: readonly MemoryRecord[], sessionId?: string): {
    records: MemoryRecord[]
    changed: Array<{ id: string; hook: string; option: 'rewritten' | 'dropped' }>
    warnings: string[]
  }
}

/**
 * 轮末提醒的内置默认文案:短、祈使句,不占预算。
 * 0.45.0 起可改(`turnEnd.prompt`)，注入与审计都用 `nudgeText()` 取生效值。
 */
const NUDGE_TEXT = DEFAULT_TURN_END_PROMPT

/** 可见域配置的最小子集(避免注入半边依赖 provider 的实现类型)。 */
interface VisibilityNoticeConfig {
  level: 'absolute' | 'normal' | 'none'
  scopes: Array<{ scope: string; kinds?: string[] }>
}

const VISIBILITY_LEVEL_TEXT: Record<VisibilityNoticeConfig['level'], string> = {
  absolute: '绝对限制：可见域外的记忆一律查不到，即使工具内部命中也不会返回；范围外也写不进去。',
  normal: '普通限制：可见域外的记忆命中时默认只返回作用域清单（outOfScope 字段：名字 / 条数 / 用途，不含记忆内容），不自动弹审批；Agent 确认这些作用域确实相关后带 requestApproval=true 才向用户发起一次审批。写入 / 删除范围外同样需要审批。',
  none: '无限制：可以读写所有作用域（当前选择仅作为下次切换的偏好保留）。',
}

const VISIBILITY_LEVEL_SHORT: Record<VisibilityNoticeConfig['level'], string> = {
  absolute: '绝对限制',
  normal: '普通限制',
  none: '无限制',
}

/** 一条权限变更（与 provider 的 PermissionNoticeChange 同形；注入半边不依赖其实现类型）。 */
export interface PermissionChangeNotice {
  event: 'granted' | 'revoked'
  scope: string
  permissions: Array<'read' | 'write'>
}

export interface PermissionNoticeInput {
  /** 可见范围是否刚刚被改过。 */
  visibilityChanged: boolean
  /** 改后的显式覆盖；null = 恢复默认（没有显式覆盖）。 */
  visibility: VisibilityNoticeConfig | null
  /** 实际生效策略；只有授权变更时用来交代当前边界。 */
  effective?: VisibilityNoticeConfig | null
  /** 本次授权变更（授予 / 撤销）。 */
  changes?: ReadonlyArray<PermissionChangeNotice>
  /** 当前会话有效授权快照；undefined = 这次没有权限变化，不输出该行。 */
  grants?: ReadonlyArray<{ scope: string; permissions: ReadonlyArray<'read' | 'write'> }>
}

function permissionText(permissions: ReadonlyArray<string>): string {
  const read = permissions.includes('read')
  const write = permissions.includes('write')
  if (read && write) return '读 + 写'
  if (write) return '写入 / 删除'
  return '只读'
}

function scopeListText(rules: ReadonlyArray<{ scope: string; kinds?: string[] }>): string {
  return rules.length > 0
    ? rules.map((rule) => (rule.kinds !== undefined && rule.kinds.length > 0
      ? `${rule.scope}（仅 ${rule.kinds.join(' / ')}）`
      : rule.scope)).join('、')
    : '（无）'
}

/**
 * 「记忆权限」变更后的上下文通知（0.25.0，统一入口）。
 *
 * 0.25.0 起输入框的「记忆范围」改名「记忆权限」：可见范围变化与 Agent / 面板造成的
 * 授权变化都走这一条 user 消息。只描述边界与权限，不回显任何记忆正文。
 */
export function renderPermissionNotice(input: PermissionNoticeInput): string {
  const lines: string[] = ['【记忆权限已更新】']
  if (input.visibilityChanged) {
    if (input.visibility === null) {
      lines.push('可见范围：已恢复默认（会话 + 项目 + global 及工作区绑定的作用域，限制等级：普通限制）。')
    } else {
      lines.push(`可见范围：${scopeListText(input.visibility.scopes)}`)
      lines.push(`限制等级：${VISIBILITY_LEVEL_TEXT[input.visibility.level]}`)
    }
  } else if (input.effective !== undefined && input.effective !== null) {
    lines.push(`可见范围（未变）：${scopeListText(input.effective.scopes)}，限制等级：${VISIBILITY_LEVEL_SHORT[input.effective.level]}。`)
  }
  const changes = input.changes ?? []
  if (changes.length > 0) {
    lines.push('本次授权变更：')
    for (const change of changes) {
      lines.push(`- ${change.event === 'granted' ? '已授予' : '已撤销'}：${change.scope}（${permissionText(change.permissions)}）`)
    }
  }
  if (input.grants !== undefined) {
    lines.push(input.grants.length > 0
      ? `当前会话授权：${input.grants.map((grant) => `${grant.scope}（${permissionText(grant.permissions)}）`).join('、')}`
      : '当前会话授权：（无）')
  }
  lines.push('请按新的权限边界工作：需要范围外信息时用 memory_scopes request 申请后再读取；被撤销的权限必须重新申请，不要绕过限制。')
  return lines.join('\n')
}

export const name = 'dsh-memory-inject'

export function apply(ctx: Context, config: MemoryInjectConfig = {}) {
  // 配置只作为兜底;provider 的 settings.json(面板可改)优先。
  const fallback = normalizeInjectSettings(config)
  const enabled = config.enabled !== false

  const settingsOf = (): InjectSettings => {
    const memory = ctx.get('memory') as MemoryWithInject | undefined
    try {
      const live = memory?.injectSettings?.()
      if (live) return live
    } catch { /* 拿不到就用配置里的 */ }
    return fallback
  }

  /** 生效的「记忆使用策略」全文(面板可整段改;留空回退内置默认)。 */
  const policyText = (): string => resolvePrompt(settingsOf().policy.prompt, POLICY_TEXT)

  /** 生效的轮末提醒文案(面板可改;留空回退内置默认)。 */
  const nudgeText = (): string => resolvePrompt(settingsOf().turnEnd.prompt, NUDGE_TEXT)

  const recallCfg = (): InjectConfig => {
    const settings = settingsOf().recall
    return { enabled: enabled && settings.enabled, topK: settings.topK, tokenBudget: settings.tokenBudget, prompt: settings.prompt }
  }
  const impressionCfg = (): RecallRenderOptions => {
    const settings = settingsOf().impression
    return {
      impression: settings.enabled,
      chars: settings.chars,
      prompt: settings.prompt,
      // 0.35.4：自动召回也走 before-inject 钩子 —— 之前只有规则段与摘要接了，
      // 每轮按用户问题召回的正文没过钩子，是三个注入通道里的漏网之鱼。
      // sessionId 由 injector 在渲染时传入（注入半边没有 agent 对象）。
      transform: (records, sid) => {
        const mem = ctx.get('memory') as MemoryWithInject | undefined
        if (records.length === 0 || typeof mem?.parseForInject !== 'function') return { records }
        try {
          const parsed = mem.parseForInject(records, sid)
          return { records: parsed.records, droppedIds: new Set(parsed.changed.filter((c) => c.option === 'dropped').map((c) => c.id)) }
        } catch {
          // 解析失败 = 没解析：记录原样进上下文，不能因为钩子坏掉就少注入记忆。
          return { records }
        }
      },
    }
  }

  const extraScopes = normalizeExtraScopes(config.extraScopes ?? [])
  const readScopesFor = (memory: InjectMemoryService, agent: unknown): string[] | undefined =>
    resolveInjectScopes(memory, agent, extraScopes, ctx.get?.('sessions') as SessionRegistry | undefined)

  /** 会话级注入状态(正文/标签/版本)与审计。 */
  const injectionState = new InjectionState()
  /**
   * 给工具半边用的会话上下文去重视图(0.21.0)。
   *
   * memory_search / memory_list 返回的摘要也属于“条目已进入上下文”：同一条记忆
   * 同版本再次命中时只回 id，正文仍由 memory_get 显式取。状态只有一份（注入半边
   * 的 InjectionState），工具侧通过 ctx.get('memoryContextDedup') 惰性读取 ——
   * 拿不到（注入半边被禁用/旧版本）就自然退化为不去重。
   *
   * 用 ctx.provide 而不是把方法挂到 memory 服务上：provider 不需要知道去重实现，
   * 工具半边也不需要依赖注入半边的内部类。
   */
  try {
    ctx.provide('memoryContextDedup', {
      /** 这批记录里哪些已经以同版本进过上下文（摘要或正文）。 */
      seen(sessionId: string, records: ReadonlyArray<{ id: string; updatedAt: number }>): Set<string> {
        return injectionState.seenInContext(sessionId, records)
      },
      /** memory_search 返回了摘要 / memory_list 返回了正文。 */
      markSummary(sessionId: string, records: ReadonlyArray<{ id: string; updatedAt: number }>): void {
        injectionState.markSummary(sessionId, records)
      },
      markContent(sessionId: string, records: ReadonlyArray<{ id: string; updatedAt: number }>): void {
        injectionState.markContent(sessionId, records)
      },
    })
  } catch (error) {
    console.warn(`[dsh-memory] 会话上下文去重服务未能注册(工具将不去重): ${error instanceof Error ? error.message : String(error)}`)
  }
  const audit = new InjectAuditStore()
  const signals = new BehaviorSignalStore()
  const callMeta = new Map<string, { name: string; description?: string }>()
  /** memory_get 调用 → 这次是否取正文；tool/result 到达后用来写 content_injected。 */
  const memoryGetCalls = new Map<string, boolean>()
  /** memory_save 调用中还没等到结果的 callId；成功后把被保存的记录记为 content_injected。 */
  const memorySaveCalls = new Set<string>()
  const sessionScopes = new Map<string, string[]>()
  const sessionAutoScopes = new Map<string, string[]>()
  /** 本轮已经发生过的 signal 驱动召回:每轮最多一次,同 tag/query 也跳过。 */
  const signalRecallTurn = new Map<string, { turn: number; key: string; tag?: string; query: string }>()
  const tagCache = new Map<string, { at: number; tags: string[] }>()
  /** 系统提示 rules 段的同源渲染缓存：pre-step 算一次，section 回调复用。 */
  const rulesCache = new Map<string, { at: number; scopes: string[]; render: RulesRender }>()
  /** 流程索引的匹配上下文:最近一次用户消息 + 最近调用过的工具名。 */
  const procedureQuery = new Map<string, string>()
  const procedureTools = new Map<string, string[]>()
  const rulesStepStart = new Map<string, number>()
  let systemPromptReady = false
  let attachedMemory: unknown = null

  // ---- 去重状态持久化:<workspace>/.dsh/dsh-memory/sessions/<session>.jsonl ----
  const stateConfig = config.sessionState ?? {}
  const stateEnabled = stateConfig.enabled !== false
  let stateWarned = false
  /** attach 之后同步给摘要器补「已做过」标记（digester 在更后面创建）。 */
  let onStateAttached: ((sessionId: string) => void) | undefined

  /** pre-step 的 agent / session/event 的 session 都能取到 header.cwd。 */
  const workspaceOf = (value: unknown): string | undefined => {
    const nested = (value as { session?: { header?: { cwd?: unknown } } } | undefined)?.session?.header?.cwd
    if (typeof nested === 'string' && nested.trim() !== '') return nested
    const direct = (value as { header?: { cwd?: unknown } } | undefined)?.header?.cwd
    return typeof direct === 'string' && direct.trim() !== '' ? direct : undefined
  }

  /** 第一次接触某个会话时挂上它的持久化 store;拿不到 cwd 就只走内存。 */
  const attachSessionState = (sessionId: string | undefined, workspace: string | undefined): void => {
    if (sessionId === undefined || !stateEnabled || injectionState.hasStore(sessionId)) return
    let root = ''
    try {
      root = stateConfig.dir !== undefined && stateConfig.dir !== ''
        ? stateConfig.dir
        : workspace !== undefined ? join(canonicalWorkspacePath(workspace), '.dsh', 'dsh-memory') : ''
    } catch { root = '' }
    if (root === '') return
    try {
      injectionState.attach(sessionId, createSessionStateStore({
        root,
        sessionId,
        ...(stateConfig.debounceMs !== undefined ? { debounceMs: stateConfig.debounceMs } : {}),
        ...(stateConfig.maxAgeDays !== undefined ? { maxAgeDays: stateConfig.maxAgeDays } : {}),
        ...(stateConfig.maxFiles !== undefined ? { maxFiles: stateConfig.maxFiles } : {}),
      }))
      onStateAttached?.(sessionId)
    } catch (error) {
      if (stateWarned) return
      stateWarned = true
      console.warn(`[dsh-memory] 初始化会话去重状态失败: ${error instanceof Error ? error.message : String(error)}；本次退化为内存去重`)
    }
  }

  const attachAudit = (memory: unknown): void => {
    const target = memory as MemoryWithInject | undefined
    if (!target || target === attachedMemory || typeof target.attachInjectAudit !== 'function') return
    try {
      target.attachInjectAudit(audit)
      attachedMemory = target
    } catch { /* 审计是可选增强 */ }
  }

  // 插件半边卸载时解绑并释放内存；provider 若已切换到新实例，detachInjectAudit
  // 会按 sink 身份判断，不会误清掉后来者的 sink。
  try {
    ctx.effect(() => () => {
      const memory = ctx.get('memory') as MemoryWithInject | undefined
      try {
        if (typeof memory?.detachInjectAudit === 'function') memory.detachInjectAudit(audit)
        else memory?.attachInjectAudit?.(null)
      } catch { /* 解绑失败不影响卸载 */ }
      attachedMemory = null
      audit.dispose()
      // 卸载前把会话去重状态的待写增量刷掉；失败只告警，不影响卸载。
      injectionState.dispose()
    }, 'dsh-memory: audit sink')
  } catch { /* 老宿主没有 ctx.effect */ }

  const recordAudit = (entry: AuditDraft): void => {
    audit.record(entry)
  }

  /** 系统提示 rules 段实际使用的 scope（与 section 回调保持同一口径）。 */
  const promptScopesFor = (memory: MemoryWithInject, agent: unknown): string[] => {
    try {
      // 显式可见范围是白名单,空数组也照用(表示本会话看不到任何规则)。
      const explicit = memory.visibleScopes?.(agent) as string[] | undefined
      if (Array.isArray(explicit)) return explicit
    } catch { /* fallthrough */ }
    try {
      const resolved = memory.resolveReadScopes?.(agent) as string[] | undefined
      if (Array.isArray(resolved) && resolved.length > 0) return resolved
    } catch { /* fallthrough */ }
    return ['global']
  }

  const sameScopes = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((scope, index) => scope === b[index])

  /** 可见域的类型白名单(scope → kinds);undefined = 不按类型过滤。 */
  const visibilityKindsFor = (memory: MemoryWithInject, agent: unknown): Record<string, readonly string[]> | undefined => {
    try {
      const policy = memory.visibilityPolicy?.(agent)
      if (policy === undefined || policy.level === 'none') return undefined
      const out: Record<string, readonly string[]> = {}
      for (const rule of policy.scopes) {
        if (rule.kinds !== undefined && rule.kinds.length > 0) out[rule.scope] = [...rule.kinds]
      }
      return Object.keys(out).length > 0 ? out : undefined
    } catch {
      return undefined
    }
  }

  const renderRulesFor = (
    memory: MemoryWithInject,
    scopes: readonly string[],
    cfg: InjectSettings['rules'],
    agent?: unknown,
  ): { ok: true; render: RulesRender } | { ok: false; errorCode: string } => {
    try {
      const raw = memory.listSync?.({
        scopes: [...scopes],
        kind: 'rule',
        limit: 100,
        ...(agent !== undefined ? { agent } : {}),
        // 0.32.0：规则段也走屏蔽过滤 —— 被屏蔽的规则不再每轮注入。
        ...(sessionIdOf(agent) !== undefined ? { sessionId: sessionIdOf(agent)! } : {}),
      }) ?? []
      // 0.35.0：注入前解析钩子 —— 规则段是"模型一定会读到"的地方，
      // 让规则自带的脚本在这里改写摘要（比如补一句"违规示例"）或整条丢弃。
      return { ok: true, render: renderRules(withInjectHooks(memory, raw, agent), cfg) }
    } catch {
      return { ok: false, errorCode: 'source_load_failed' }
    }
  }

  /**
   * 把一批记录过一遍 before-inject 钩子（0.35.0）。
   *
   * provider 不支持（老版本）或钩子关掉时原样返回 —— 注入链路不能因为钩子不可用
   * 就少注入记忆。解析失败也只是"没解析"，记录原样进上下文。
   */
  const withInjectHooks = (
    memory: MemoryWithInject,
    records: readonly MemoryRecord[],
    agent?: unknown,
  ): readonly MemoryRecord[] => {
    if (records.length === 0 || typeof memory.parseForInject !== 'function') return records
    try {
      const parsed = memory.parseForInject(records, sessionIdOf(agent))
      return parsed.records
    } catch {
      return records
    }
  }

  const rememberCallMeta = (callId: unknown, name: string, description?: string): void => {
    if (typeof callId !== 'string' || callId === '') return
    callMeta.set(callId, { name, ...(description !== undefined ? { description } : {}) })
    if (callMeta.size > 500) {
      const oldest = callMeta.keys().next()
      if (!oldest.done) callMeta.delete(oldest.value)
    }
  }

  /** 记住这次 memory_get 是否取正文；结果到达后无论 autoRecall 开关都会用到。 */
  const rememberMemoryGetCall = (callId: unknown, content: boolean): void => {
    if (typeof callId !== 'string' || callId === '') return
    memoryGetCalls.set(callId, content)
    if (memoryGetCalls.size > 500) {
      const oldest = memoryGetCalls.keys().next()
      if (!oldest.done) memoryGetCalls.delete(oldest.value)
    }
  }

  /**
   * memory_get 已把正文放进当前上下文 → 记为 content_injected，后续 recall/digest
   * 的同一条记忆会被会话级去重跳过。只取 summary / tags / 元数据时不标记。
   */
  const markMemoryGetContent = (sessionId: string, memory: MemoryWithInject, event: unknown): void => {
    try {
      const ids = memoryGetResultIds(event)
      if (ids.length === 0 || typeof memory.getByIds !== 'function') return
      const found = memory.getByIds(ids)
      if (found.length === 0) return
      injectionState.markContent(sessionId, found.map((record) => ({ id: record.id, updatedAt: record.updatedAt })))
    } catch { /* 去重状态是尽力而为，不能影响工具结果 */ }
  }

  /** 记住这次 memory_save 的 callId；结果成功到达后才知道记录 id。 */
  const rememberMemorySaveCall = (callId: unknown): void => {
    if (typeof callId !== 'string' || callId === '') return
    memorySaveCalls.add(callId)
    if (memorySaveCalls.size > 500) {
      const oldest = memorySaveCalls.values().next()
      if (!oldest.done) memorySaveCalls.delete(oldest.value)
    }
  }

  /**
   * memory_save 成功 → 这条记忆的正文**已经由模型自己写进上下文**（写入语句就在
   * tool/call 的参数里），和 memory_get 取正文同一口径记为 content_injected：
   * 本会话后续的摘要 / 召回不再把刚写进去的内容原样塞回来（0.17.0 之前的实况是
   * 下一轮 recall 会把保存的记忆再注入一遍，然后才被去重）。
   *
   * 只在保存成功时标记：失败 / 被拒绝的保存没有可信的记录 id，也没有"正文已在
   * 上下文里"这一事实。与 memory_get 一样，去重标记独立于 autoRecall 开关。
   */
  const markMemorySaveContent = (
    sessionId: string,
    memory: MemoryWithInject,
    event: unknown,
    context: { turn?: number; step?: number; callId?: string } = {},
  ): void => {
    try {
      const ids = memorySaveResultIds(event)
      if (ids.length === 0 || typeof memory.getByIds !== 'function') return
      const found = memory.getByIds(ids)
      if (found.length === 0) return
      injectionState.markContent(sessionId, found.map((record) => ({ id: record.id, updatedAt: record.updatedAt })))
      // 这条状态变化要能从审计里查到，否则后续 recall 的 dedup 列表会显得没来由。
      recordAudit({
        kind: 'lifecycle',
        channel: 'lifecycle',
        stage: 'content_pinned',
        outcome: 'success',
        reasonCode: 'saved_in_context',
        trigger: 'memory_save',
        sessionId,
        ...(context.callId !== undefined ? { operationId: context.callId } : {}),
        ...(context.turn !== undefined ? { turn: context.turn } : {}),
        ...(context.step !== undefined ? { step: context.step } : {}),
        selected: { contentIds: found.map((record) => record.id), hintIds: [], count: found.length },
      })
    } catch { /* 去重状态是尽力而为，不能影响工具结果 */ }
  }

  /** 记录本会话最近用过的工具名,给流程索引做触发词匹配。 */
  const rememberProcedureTool = (sessionId: string, tool: string): void => {
    const recent = procedureTools.get(sessionId) ?? []
    if (recent[recent.length - 1] === tool) return
    recent.push(tool)
    if (recent.length > 12) recent.shift()
    procedureTools.set(sessionId, recent)
  }

  const excludedIds = (memory: InjectMemoryService, _scopes: readonly string[] | undefined): ReadonlySet<string> => {
    try {
      // 0.36.0：supersedes 支持跨作用域，修正版可能不在本次注入的 scopes 里；
      // 退役 id 必须扫全部 scope（省略参数），否则 global 里的修正版挡不住 project 旧记录。
      return new Set(memory.supersededIds?.() ?? [])
    } catch {
      return new Set()
    }
  }

  // One injector per activation: its repeat-suppression state must live across
  // the steps of a turn (a per-step instance would re-inject every step).
  const scopesForSession = (sessionId: string, memory: InjectMemoryService, session: unknown): string[] => {
    const known = sessionScopes.get(sessionId)
    if (known !== undefined) return known
    try {
      const resolved = memory.resolveReadScopes?.({ session }) as string[] | undefined
      if (Array.isArray(resolved)) {
        sessionScopes.set(sessionId, resolved)
        return resolved
      }
    } catch { /* 拿不到就用空集合;下次 pre-step 会补 */ }
    return []
  }

  /** 自动召回专用范围:只保留 global + 当前会话 + 当前工作区。 */
  const autoScopesForSession = (
    sessionId: string,
    memory: InjectMemoryService | undefined,
    session: unknown,
    fallback: readonly string[],
  ): string[] | undefined => {
    const known = sessionAutoScopes.get(sessionId)
    if (known !== undefined) return known
    let scopes: string[] | undefined
    try {
      const agent = { session }
      scopes = autoRecallScopes(memory?.resolveReadScopes?.(agent) ?? fallback, memory?.defaultScopes?.(agent))
    } catch { return undefined }
    if (scopes !== undefined) sessionAutoScopes.set(sessionId, scopes)
    return scopes
  }

  /**
   * 触发词 = 设置里的额外标签 ∪ 当前记忆库里已有的标签(可关)。
   * 后者让“记忆标签”本身成为触发词,不需要用户把每个标签抄进设置。
   * listSync 只读内存快照;30 秒缓存避免每条 assistant 消息都扫一遍。
   */
  const triggerTags = (
    memory: InjectMemoryService | undefined,
    sessionId: string,
    scopes: readonly string[],
    auto: InjectSettings['autoRecall'],
  ): string[] => {
    const configured = auto.tags
    if (!auto.useMemoryTags || !memory?.listSync) return configured
    const cacheKey = `${sessionId}|${scopes.join('|')}`
    const now = Date.now()
    const cached = tagCache.get(cacheKey)
    if (cached !== undefined && now - cached.at < 30_000) return cached.tags
    const tags: string[] = []
    const seen = new Set<string>()
    const add = (tag: string): void => {
      const value = tag.trim()
      const key = value.toLowerCase()
      if (value === '' || seen.has(key)) return
      seen.add(key)
      tags.push(value)
    }
    for (const tag of configured) add(tag)
    try {
      const records = memory.listSync({ scopes: [...scopes], limit: 1000, sessionId })
      for (const record of records) for (const tag of record.tags ?? []) add(String(tag))
    } catch { /* 读不到记忆标签就只用配置标签 */ }
    const limited = tags.slice(0, 200)
    tagCache.set(cacheKey, { at: now, tags: limited })
    if (tagCache.size > 200) {
      const oldest = tagCache.keys().next()
      if (!oldest.done) tagCache.delete(oldest.value)
    }
    return limited
  }

  const observeSignal = (
    sessionId: string,
    signal: BehaviorSignal | undefined,
    context: { turn?: number; step?: number } = {},
  ): void => {
    if (!signal || !signals.note(sessionId, signal)) return
    const query = sanitizeAuditText(signal.query)
    recordAudit({
      kind: 'signal',
      channel: 'signal',
      stage: 'signal_queued',
      outcome: 'success',
      reasonCode: 'queued',
      sessionId,
      trigger: signal.reason,
      phase: signal.phase,
      ...(context.turn !== undefined ? { turn: context.turn } : {}),
      ...(context.step !== undefined ? { step: context.step } : {}),
      ...(signal.callId !== undefined ? { operationId: signal.callId } : {}),
      ...(query !== undefined ? { query } : {}),
      signal: {
        key: signal.key,
        reason: signal.reason,
        ...(signal.errorClass ? { errorClass: signal.errorClass } : {}),
        ...(signal.tool ? { tool: signal.tool } : {}),
        ...(signal.tag ? { tag: signal.tag } : {}),
        ...(signal.source ? { source: signal.source } : {}),
        ...(signal.callId !== undefined ? { callId: signal.callId } : {}),
      },
    })
  }

  /** 记忆工具自身的调用:不属于注入评估,但它是审计里最有用的轨迹锚点。 */
  const MEMORY_TOOL_NAMES = new Set(['memory_save', 'memory_search', 'memory_forget', 'memory_list', 'memory_get', 'memory_scopes', 'memory_block'])
  const rememberMemoryToolCall = (
    sessionId: string,
    data: Record<string, unknown>,
  ): void => {
    const callId = typeof data.callId === 'string' ? data.callId : undefined
    const tool = typeof data.name === 'string' ? data.name : undefined
    if (callId === undefined || tool === undefined || !MEMORY_TOOL_NAMES.has(tool)) return
    const turn = typeof data.turn === 'number' ? data.turn : undefined
    const step = typeof data.step === 'number' ? data.step : undefined
    recordAudit({
      kind: 'signal',
      channel: 'signal',
      stage: 'tool_call',
      outcome: 'success',
      reasonCode: 'memory_tool',
      trigger: 'memory_tool',
      sessionId,
      operationId: callId,
      ...(turn !== undefined ? { turn } : {}),
      ...(step !== undefined ? { step } : {}),
      signal: { key: callId, reason: 'memory_tool', tool, source: 'tool', callId },
    })
  }

  const injector = new MemoryInjector(
    async (query, signal, scopes, kinds, sessionId) => {
      const memory = ctx.get('memory') as MemoryWithInject | undefined
      if (!memory?.search) return []
      return memory.search({
        text: query,
        signal,
        topK: recallCfg().topK,
        ...(scopes !== undefined ? { scopes: [...scopes] } : {}),
        ...(kinds !== undefined ? { kinds } : {}),
        // 0.32.0：注入侧没有 agent 对象，但有会话 id —— provider 用它合并会话级
        // 屏蔽（工作区级由 scopes 里的 project: 键确定）。
        ...(sessionId !== undefined ? { sessionId } : {}),
      })
    },
    recallCfg,
    impressionCfg,
    injectionState,
  )

  // 摘要:provider 没有 list(旧版/半边加载失败)时自动退化为"不发摘要"。
  const digester = new MemoryDigester(async (scopes, agent) => {
    const memory = ctx.get('memory') as MemoryWithInject | undefined
    if (!memory?.list) return []
    return memory.list({
      ...(scopes !== undefined ? { scopes: [...scopes] } : {}),
      limit: 200,
      ...(agent !== undefined ? { agent } : {}),
      ...(sessionIdOf(agent) !== undefined ? { sessionId: sessionIdOf(agent)! } : {}),
    })
  })
  // 持久化状态恢复后，把「摘要已做过」同步给摘要器，避免插件重载后重复注入。
  onStateAttached = (sessionId) => {
    if (injectionState.digestDoneOf(sessionId)) digester.seedDone(sessionId)
  }

  // 规则增量:一个激活一个实例,跨轮记住每条规则上一轮的样子(编辑后才补提醒)。
  const rulesDelta = new RulesDeltaInjector()

  /**
   * 可观测行为信号 → 下一次 pre-step 的定向召回。
   * 只消费宿主公开的 session/event;不读取隐藏思维链,不记录工具原始参数。
   */
  try {
    ctx.on('session/event', (session: unknown, event: unknown) => {
      try {
        const sessionId = (session as { id?: unknown } | undefined)?.id
        if (typeof sessionId !== 'string' || sessionId === '') return
        const type = (event as { type?: unknown } | undefined)?.type
        const data = (event as { data?: Record<string, unknown> } | undefined)?.data ?? {}
        const memory = ctx.get('memory') as MemoryWithInject | undefined
        if (memory) attachAudit(memory)
        // 先挂持久化 store：compaction 的 clear 要能删到对应文件。
        attachSessionState(sessionId, workspaceOf(session))

        // 轮末提醒 smart 模式：记录本轮工具调用名（turn-stopping 时判定并清空）。
        // 放在 autoRecall 闸门前，保证自动召回关闭时也能判断上一轮末尾是否已 memory_save。
        if (type === 'tool/call') {
          currentTurnToolCalls.push(typeof data.name === 'string' ? data.name : 'tool')
        }

        // 记忆工具调用先落一条锚点审计：即使自动召回关闭、或该工具没有命中
        // 任何触发标签，用户也能从审计面板/记忆视图精确跳回轨迹里的那一次调用。
        if (type === 'tool/call') rememberMemoryToolCall(sessionId, data)

        if (type === 'compaction/start' || type === 'compaction/end') {
          // 上下文重建:旧去重状态不再可信,允许摘要/正文重新进入。
          // 审计也要留下分界，否则压缩前后的记录会被误读成同一段上下文。
          recordAudit({
            kind: 'lifecycle', channel: 'lifecycle', stage: 'compaction',
            outcome: 'success', reasonCode: 'context_compacted', sessionId,
          })
          injectionState.clear(sessionId)
          signals.clear(sessionId)
          signalRecallTurn.delete(sessionId)
          digester.reset(sessionId)
          sessionScopes.delete(sessionId)
          sessionAutoScopes.delete(sessionId)
          rulesCache.delete(sessionId)
          rulesStepStart.delete(sessionId)
          procedureQuery.delete(sessionId)
          procedureTools.delete(sessionId)
          for (const key of tagCache.keys()) if (key.startsWith(`${sessionId}|`)) tagCache.delete(key)
          callMeta.clear()
          memoryGetCalls.clear()
          memorySaveCalls.clear()
          currentTurnToolCalls = []
          return
        }

        // memory_get 的正文去重必须独立于 autoRecall 开关：哪怕行为信号召回关着，
        // 普通每轮召回 / 摘要仍会注入同一段正文。这里在 autoRecall 闸门前记录。
        if (type === 'tool/call' && data.name === 'memory_get') {
          rememberMemoryGetCall(data.callId, memoryGetRequestsContent(data.arguments))
        } else if (type === 'tool/call' && data.name === 'memory_save') {
          rememberMemorySaveCall(data.callId)
        } else if (type === 'tool/result') {
          const callId = (data.message as { source?: { callId?: unknown } } | undefined)?.source?.callId
          if (typeof callId === 'string') {
            const takesContent = memoryGetCalls.get(callId)
            memoryGetCalls.delete(callId)
            const isError = toolResultFailure(event).isError
            if (takesContent === true && memory !== undefined && !isError) {
              markMemoryGetContent(sessionId, memory, event)
            } else if (memorySaveCalls.delete(callId) && memory !== undefined && !isError) {
              const turn = typeof data.turn === 'number' ? data.turn : undefined
              const step = typeof data.step === 'number' ? data.step : undefined
              markMemorySaveContent(sessionId, memory, event, {
                callId,
                ...(turn !== undefined ? { turn } : {}),
                ...(step !== undefined ? { step } : {}),
              })
            }
          }
        }
        const settings = enabled ? settingsOf() : undefined
        const auto = settings?.autoRecall
        if (!auto?.enabled) return
        const allScopes = scopesForSession(sessionId, memory as InjectMemoryService, session)
        const scopes = autoScopesForSession(sessionId, memory, session, allScopes)
        if (scopes === undefined) return
        const tags = triggerTags(memory as InjectMemoryService | undefined, sessionId, scopes, auto)

        if (type === 'tool/call') {
          const tool = typeof data.name === 'string' ? data.name : 'tool'
          rememberProcedureTool(sessionId, tool)
          const callId = typeof data.callId === 'string' ? data.callId : undefined
          const args = typeof data.arguments === 'string'
            ? data.arguments
            : (() => { try { return JSON.stringify(data.arguments ?? '') } catch { return '' } })()
          // 工具调用必须有显式的 description 才允许触发高风险召回：
          // 没有 description 的工具（memory_search、memory_*、以及其它不带该字段的
          // 工具）不应该因为参数/工具名里恰好出现标签就再注入一次记忆——尤其
          // memory_search 本身就是取记忆，再触发一次会把摘要/正文重复塞进上下文。
          const rawDescription = toolCallDescription(data.arguments)
          const description = auto.useToolDescription ? rawDescription : undefined
          rememberCallMeta(data.callId, tool, description)
          const turn = typeof data.turn === 'number' ? data.turn : undefined
          const step = typeof data.step === 'number' ? data.step : undefined
          if (!MEMORY_TOOL_NAMES.has(tool) && rawDescription !== undefined && rawDescription !== '') {
            observeSignal(sessionId, highRiskSignal(tool, args, {
              tags,
              ...(description !== undefined ? { description } : {}),
              ...(callId !== undefined ? { callId } : {}),
              useToolDescription: auto.useToolDescription,
              maxQueryChars: auto.maxQueryChars,
            }), {
              ...(turn !== undefined ? { turn } : {}),
              ...(step !== undefined ? { step } : {}),
            })
          }
          return
        }
        if (type === 'tool/result') {
          const failure = toolResultFailure(event)
          if (!failure.isError) return
          const message = data.message as { source?: { callId?: unknown } } | undefined
          const callId = message?.source?.callId
          const meta = typeof callId === 'string' ? callMeta.get(callId) : undefined
          const description = auto.useToolDescription ? meta?.description : undefined
          const turn = typeof data.turn === 'number' ? data.turn : undefined
          const step = typeof data.step === 'number' ? data.step : undefined
          observeSignal(sessionId, failureSignal(meta?.name, failure.code, failure.message, {
            ...(description !== undefined ? { description } : {}),
            ...(typeof callId === 'string' ? { callId } : {}),
            maxQueryChars: auto.maxQueryChars,
          }), {
            ...(turn !== undefined ? { turn } : {}),
            ...(step !== undefined ? { step } : {}),
          })
          return
        }
        // 可见 assistant 输出 / 任务清单 / 命令 / goal:命中记忆标签就排队一次召回。
        // 只读 text 块,不读 reasoning/隐藏思维链。
        if (type === 'assistant/message' || type === 'todo/write' || type === 'command/run' || type === 'goal/change') {
          const text = type === 'assistant/message' ? assistantVisibleText(event)
            : type === 'todo/write' ? todoText(event)
              : type === 'command/run' ? commandText(event)
                : goalText(event)
          const source = type === 'assistant/message' ? 'assistant'
            : type === 'todo/write' ? 'todo'
              : type === 'command/run' ? 'command' : 'goal'
          observeSignal(sessionId, text === undefined ? undefined : textTagSignal(text, {
            tags,
            source,
            maxQueryChars: auto.maxQueryChars,
          }))
          return
        }
      } catch { /* 观察者失败绝不影响会话事件发布 */ }
    })
  } catch { /* 老宿主没有 session/event:行为召回自动缺席 */ }

  // 系统提示:记忆使用策略(常驻) + 硬性规则(kind='rule')。
  // 两者都用函数形式,面板开关/规则改动下一步就生效;文本稳定时可随前缀缓存。
  ctx.inject(['systemPrompt'], (scoped: Context) => {
    const systemPrompt = (scoped as { systemPrompt?: { section(section: unknown): unknown } }).systemPrompt
    if (!systemPrompt?.section) return
    try {
      systemPrompt.section({
        name: 'memory:policy',
        order: 650,
        // 0.60.2：交给宿主的系统提示段统一带来源标记（下面两个 section 同口径）。
        text: () => (enabled && settingsOf().policy.enabled ? markAutoInjected(policyText()) : ''),
      })
      systemPrompt.section({
        name: 'memory:rules',
        order: 660,
        text: (context: { agent?: unknown }) => {
          if (!enabled || !settingsOf().rules.enabled) return ''
          const memory = ctx.get('memory') as MemoryWithInject | undefined
          if (!memory?.listSync) return ''
          const scopes = promptScopesFor(memory, context?.agent)
          const sessionId = sessionIdOf(context?.agent)
          const started = sessionId === undefined ? undefined : rulesStepStart.get(sessionId)
          const cached = sessionId === undefined ? undefined : rulesCache.get(sessionId)
          // pre-step 已经算过同一份渲染时直接复用：审计与系统提示必须是同一份文本。
          if (cached !== undefined && started !== undefined && cached.at >= started && sameScopes(cached.scopes, scopes)) {
            return markAutoInjected(cached.render.text)
          }
          const rendered = renderRulesFor(memory, scopes, settingsOf().rules, context?.agent)
          if (!rendered.ok) return ''
          if (sessionId !== undefined) rulesCache.set(sessionId, { at: Date.now(), scopes, render: rendered.render })
          return markAutoInjected(rendered.render.text)
        },
      })
      systemPrompt.section({
        name: 'memory:procedures',
        order: 655,
        text: (context: { agent?: unknown }) => {
          if (!enabled || !settingsOf().procedures.enabled) return ''
          const memory = ctx.get('memory') as MemoryWithInject | undefined
          if (!memory?.listSync) return ''
          const scopes = promptScopesFor(memory, context?.agent)
          const sessionId = sessionIdOf(context?.agent)
          let records: MemoryRecord[] = []
          let current: string[] | undefined
          try {
            current = memory.defaultScopes?.(context?.agent)
            records = memory.listSync({
              scopes: [...scopes],
              kind: 'procedure',
              limit: 200,
              ...(context?.agent !== undefined ? { agent: context.agent } : {}),
              ...(sessionId !== undefined ? { sessionId } : {}),
            })
          } catch {
            return ''
          }
          const rendered = renderProcedureIndex(records, settingsOf().procedures, {
            ...(sessionId !== undefined && procedureQuery.has(sessionId) ? { query: procedureQuery.get(sessionId) } : {}),
            ...(sessionId !== undefined && procedureTools.has(sessionId) ? { tools: procedureTools.get(sessionId) } : {}),
            projectScopes: scopes.filter(scope => scope.startsWith('project:') && (!current || current.includes(scope))),
          })
          return markAutoInjected(rendered?.text ?? '')
        },
      })
      systemPromptReady = true
    } catch {
      /* 重复注册或老宿主没有 section 契约:规则段缺席不影响注入 */
      systemPromptReady = false
    }
  })

  // 轮末提醒:本轮跑过多步(不是闲聊),下一轮第一步附带一句提醒。
  let maxStep = 0
  let pendingNudge = false
  /**
   * smart 模式用：当前这一轮里观察到的工具调用名（按时间顺序）。
   * turn-stopping 时判定并清空，保证下一轮只统计它自己的调用。
   */
  let currentTurnToolCalls: string[] = []
  ctx.on('agent/turn-stopping', () => {
    // 轮末把待写的去重增量刷掉：即使下一轮开始前进程退出，状态也只丢一个窗口。
    injectionState.flushAll()
    const calls = currentTurnToolCalls
    currentTurnToolCalls = []
    const turnEnd = settingsOf().turnEnd
    if (!enabled || !turnEnd.enabled) return
    if (maxStep < 2) return
    if (turnEnd.mode === 'smart') {
      const tail = calls.slice(-turnEnd.checkLastCalls)
      // 上一轮末尾已经 memory_save 落过盘：不再提醒。
      if (tail.includes('memory_save')) return
    }
    pendingNudge = true
  })

  ctx.on('agent/pre-step', async (input, next) => {
    // Runs outermost (prepend), so `next()` yields the fully assembled decision.
    const decision = await next()
    // A rejected step must pass through untouched — never rebuild the decision.
    if (!decision || decision.kind === 'reject' || input.signal?.aborted) return decision
    // optional capability: absence (or partial load) → pass through untouched
    const memory = ctx.get('memory') as MemoryWithInject | undefined
    if (!memory) return decision
    attachAudit(memory)

    const agent = (input as { agent?: unknown }).agent
    const step = (input as { step?: number }).step ?? 1
    const turnValue = (input as { turn?: unknown }).turn
    const turn = typeof turnValue === 'number' && Number.isFinite(turnValue) ? turnValue : undefined
    const stepStartedAt = Date.now()
    if (step === 1) maxStep = 0
    maxStep = Math.max(maxStep, step)

    const sessionId = sessionIdOf(agent)
    // 第一步接触会话时恢复持久化去重状态（读盘只发生一次）。
    attachSessionState(sessionId, workspaceOf(agent))
    if (sessionId !== undefined) rulesStepStart.set(sessionId, stepStartedAt)
    const scopes = readScopesFor(memory, agent)
    // 可见域的类型白名单:召回/摘要/规则/流程索引都按它收窄,避免"只让看 global
    // 的 rule"之后又从其它类型里召回正文。
    const visibleKinds = visibilityKindsFor(memory, agent)
    // 面板保存可见范围 / Agent 申请或用户撤销授权后,下一次 pre-step 用一条 user
    // 消息告知 Agent 权限边界已变(0.25.0：两种变更统一走 renderPermissionNotice)。
    const visibilityNotice = memory.takeVisibilityNotice?.(agent)
    const permissionNotice = memory.takePermissionNotice?.(agent)
    const permissionChanges = (permissionNotice?.changes ?? [])
      .filter((change) => change !== null && change !== undefined && typeof change.scope === 'string' && change.scope !== '')
      .map((change) => ({
        event: change.event === 'revoked' ? 'revoked' as const : 'granted' as const,
        scope: String(change.scope),
        permissions: (Array.isArray(change.permissions) ? change.permissions : [])
          .filter((permission): permission is 'read' | 'write' => permission === 'read' || permission === 'write'),
      }))
    const permissionGrants = (permissionNotice?.grants ?? [])
      .filter((grant) => grant !== null && grant !== undefined && typeof grant.scope === 'string' && grant.scope !== '')
      .map((grant) => ({
        scope: String(grant.scope),
        permissions: (Array.isArray(grant.permissions) ? grant.permissions : [])
          .filter((permission): permission is 'read' | 'write' => permission === 'read' || permission === 'write'),
      }))
    let autoScopes: string[] | undefined
    try {
      autoScopes = autoRecallScopes(memory.resolveReadScopes?.(agent) ?? scopes, memory.defaultScopes?.(agent))
    } catch { /* 无法确认归属时跳过本次行为召回。 */ }
    if (sessionId !== undefined) {
      if (scopes) sessionScopes.set(sessionId, [...scopes])
      else sessionScopes.delete(sessionId)
      if (autoScopes) sessionAutoScopes.set(sessionId, [...autoScopes])
      else sessionAutoScopes.delete(sessionId)
    }
    const exclude = excludedIds(memory, scopes)
    const excludeAuto = excludedIds(memory, autoScopes)
    const signal = sessionId === undefined ? undefined : signals.take(sessionId)
    let usableSignal = autoScopes === undefined ? undefined : signal
    const turnKey = turn ?? step
    const userQuery = pickQueryText(input.messages as never)
    if (sessionId !== undefined && userQuery !== '') procedureQuery.set(sessionId, userQuery)
    const phase = detectPhase(userQuery)
    const userQueryField = sanitizeAuditText(userQuery)
    const auditBase = (channel: AuditChannel, extra: AuditDraft): AuditDraft => ({
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(turn !== undefined ? { turn } : {}),
      ...(step !== undefined ? { step } : {}),
      phase,
      channel,
      ...extra,
    })

    if (!enabled) {
      if (step === 1) {
        recordAudit(auditBase('lifecycle', {
          kind: 'lifecycle', stage: 'disabled', outcome: 'skipped', reasonCode: 'injection_disabled',
        }))
      }
      return decision
    }
    const settings = settingsOf()

    // 每轮最多一次 signal 驱动召回:一轮里的第二个信号不再强制检索。
    // 同 tag / 同 query 的重复信号单独给出更精确的审计原因。
    let signalDropReason: string | undefined
    if (usableSignal !== undefined && sessionId !== undefined) {
      const used = signalRecallTurn.get(sessionId)
      if (used !== undefined && used.turn === turnKey) {
        signalDropReason = used.tag !== undefined && usableSignal.tag !== undefined && used.tag === usableSignal.tag
          ? 'same_tag'
          : used.query === usableSignal.query ? 'same_query' : 'turn_capped'
        usableSignal = undefined
      }
    }

    // 本步的评估先收集，等最终消息组装/校验完成后再统一写 evaluation + delivery。
    // 这样可以准确表达“评估选中了 X”与“消息真的追加了吗”两件不同的事。
    const staged: AuditDraft[] = []
    const parts: string[] = []
    const messageChannels = new Set<AuditChannel>()
    const stage = (entry: AuditDraft): void => { staged.push(entry) }

    // 权限边界刚被改过（可见范围 / 会话授权）:先告知,再走后续召回/摘要。只注入规则说明,不回显记忆。
    if (visibilityNotice !== undefined || permissionChanges.length > 0) {
      let effective: VisibilityNoticeConfig | undefined
      try {
        const policy = memory.visibilityPolicy?.(agent)
        if (policy !== undefined && policy !== null) {
          const level = policy.level === 'absolute' || policy.level === 'none' ? policy.level : 'normal'
          const rules = Array.isArray(policy.scopes)
            ? policy.scopes.flatMap((rule) => (rule !== null && rule !== undefined && typeof rule.scope === 'string' && rule.scope !== ''
              ? [{ scope: rule.scope, ...(Array.isArray(rule.kinds) && rule.kinds.length > 0 ? { kinds: rule.kinds.map(String) } : {}) }]
              : []))
            : []
          effective = { level, scopes: rules }
        }
      } catch { effective = undefined }
      const noticeText = renderPermissionNotice({
        visibilityChanged: visibilityNotice !== undefined,
        visibility: visibilityNotice?.config ?? null,
        ...(effective !== undefined ? { effective } : {}),
        ...(permissionChanges.length > 0 ? { changes: permissionChanges } : {}),
        ...(permissionNotice?.grants !== undefined ? { grants: permissionGrants } : {}),
      })
      parts.push(noticeText)
      messageChannels.add('policy')
      const injectedNotice = markAutoInjected(noticeText)
      stage(auditBase('policy', {
        kind: 'evaluation', stage: 'rendered', outcome: 'success', reasonCode: 'permission_changed',
        // 审计记的是这段文本**带前缀进入上下文**后的形态（整条消息的 delivery 另记一次）。
        delivery: { status: 'unknown', appended: null, textChars: injectedNotice.length, textHash: hashAuditText(injectedNotice) },
      }))
    }

    if (signal !== undefined && usableSignal === undefined) {
      recordAudit(auditBase('signal', {
        kind: 'signal', stage: 'signal_dropped', outcome: 'skipped',
        reasonCode: signalDropReason ?? 'auto_scope_unavailable',
        trigger: signal.reason, phase: signal.phase,
        ...(signal.callId !== undefined ? { operationId: signal.callId } : {}),
        signal: {
          key: signal.key,
          reason: signal.reason,
          ...(signal.tag ? { tag: signal.tag } : {}),
          ...(signal.tool ? { tool: signal.tool } : {}),
          ...(signal.callId !== undefined ? { callId: signal.callId } : {}),
        },
      }))
    }
    if (usableSignal !== undefined) {
      recordAudit(auditBase('signal', {
        kind: 'signal', stage: 'signal_consumed', outcome: 'success', reasonCode: 'consumed',
        trigger: usableSignal.reason, phase: usableSignal.phase,
        ...(usableSignal.callId !== undefined ? { operationId: usableSignal.callId } : {}),
        signal: {
          key: usableSignal.key,
          reason: usableSignal.reason,
          ...(usableSignal.tag ? { tag: usableSignal.tag } : {}),
          ...(usableSignal.tool ? { tool: usableSignal.tool } : {}),
          ...(usableSignal.errorClass ? { errorClass: usableSignal.errorClass } : {}),
          ...(usableSignal.source ? { source: usableSignal.source } : {}),
          ...(usableSignal.callId !== undefined ? { callId: usableSignal.callId } : {}),
        },
      }))
    }

    // 规则增量:别的会话新加/改过的规则,在本轮第一步给旧会话补一次。
    // `delta !== false` 而不是 `=== true`:老 provider 的 settings 快照没有这个
    // 字段时要按"开"处理,否则升级当天等于静默关掉。
    if (step === 1 && settings.rules.enabled) {
      if (settings.rules.delta === false) {
        stage(auditBase('rules_delta', {
          kind: 'evaluation', stage: 'skipped', outcome: 'skipped', reasonCode: 'disabled',
        }))
      } else {
        const delta = rulesDelta.maybeInjectDetailed(agent, memory, settings.rules)
        if (delta.text !== undefined) {
          parts.push(delta.text)
          messageChannels.add('rules_delta')
          if (sessionId !== undefined && delta.injectedEntries !== undefined) {
            injectionState.markContent(sessionId, delta.injectedEntries)
          }
          stage(auditBase('rules_delta', {
            kind: 'evaluation', stage: 'rendered', outcome: 'success', reasonCode: 'delta_rendered',
            selected: { contentIds: delta.changes.map((change) => change.id), hintIds: [], count: delta.records.length },
            budgets: { rules_delta: auditBudget(Math.max(settings.rules.tokenBudget, 600), delta.tokens ?? 0) },
            limits: { maxItems: settings.rules.maxItems, budgets: { rules: settings.rules.tokenBudget } },
          }))
        } else {
          stage(auditBase('rules_delta', {
            kind: 'evaluation', stage: 'skipped', outcome: 'skipped',
            reasonCode: delta.changes.length === 0 ? 'no_changes' : 'nothing_to_render',
          }))
        }
      }
    }

    // 轮末提醒:下一轮第一步附带一句提醒。
    if (step === 1) {
      if (!settings.turnEnd.enabled) {
        stage(auditBase('nudge', { kind: 'evaluation', stage: 'skipped', outcome: 'skipped', reasonCode: 'disabled' }))
      } else if (pendingNudge) {
        pendingNudge = false
        // 审计必须记**实际注入**的那份文本：提示词可改后，哈希内置常量就不再等价，
        // 0.60.2 起还带着统一来源前缀；parts 里保持纯文本，避免最终出口重复包一层。
        const text = nudgeText()
        parts.push(text)
        messageChannels.add('nudge')
        const injected = markAutoInjected(text)
        stage(auditBase('nudge', {
          kind: 'evaluation', stage: 'rendered', outcome: 'success', reasonCode: 'turn_end',
          delivery: { status: 'unknown', appended: null, textChars: injected.length, textHash: hashAuditText(injected) },
        }))
      } else {
        stage(auditBase('nudge', { kind: 'evaluation', stage: 'skipped', outcome: 'skipped', reasonCode: 'not_due' }))
      }
    }

    // 摘要（每个会话一次）。
    if (settings.digest.enabled) {
      let digestStats: DigestStats | undefined
      const outcome = await digester.maybeDigestOutcome(sessionId, scopes, (records) => {
        // 0.35.0：摘要也走注入前解析 —— 正文可能被规则脚本改写，
        // 所以渲染的必须是解析后的那一份，否则改了等于没改。
        const rendered = renderDigest(withInjectHooks(memory, records, agent), settings.digest)
        digestStats = rendered?.stats
        return rendered
      }, agent)
      // 失败也记 done（与内存行为一致：摘要不逐轮重试）；落盘后重载不再重复发。
      if (sessionId !== undefined && outcome.status !== 'skipped') injectionState.markDigestDone(sessionId)
      if (outcome.status === 'failed') {
        stage(auditBase('digest', {
          kind: 'evaluation', stage: 'source_load', outcome: 'failed', reasonCode: outcome.errorCode,
          trigger: 'turn_start',
          sourceLoad: { ok: false, errorCode: outcome.errorCode },
          error: { stage: 'source_load', code: outcome.errorCode },
        }))
      } else if (outcome.status === 'ok' && outcome.empty) {
        stage(auditBase('digest', {
          kind: 'evaluation', stage: 'source_load', outcome: 'skipped', reasonCode: 'no_candidates',
          trigger: 'turn_start',
          candidates: outcome.candidates,
          sourceLoad: { ok: true, count: outcome.candidates },
          limits: { topK: settings.digest.topK, budgets: { digest: settings.digest.tokenBudget, hints: settings.digest.hintBudget } },
        }))
      } else if (outcome.status === 'ok' && outcome.value !== undefined && digestStats !== undefined) {
        if (sessionId !== undefined) {
          injectionState.markContent(sessionId, digestStats.bodyEntries)
          injectionState.markHint(sessionId, digestStats.hintEntries)
        }
        parts.push(outcome.value.text)
        messageChannels.add('digest')
        stage(auditBase('digest', {
          kind: 'evaluation', stage: 'rendered', outcome: digestStats.omitted.length > 0 ? 'partial' : 'success',
          reasonCode: digestStats.omitted.length > 0 ? 'rendered_partial' : 'rendered',
          trigger: 'turn_start',
          candidates: digestStats.candidates,
          selected: {
            contentIds: digestStats.bodyIds,
            hintIds: digestStats.hintIds,
            count: digestStats.bodyIds.length,
          },
          omitted: digestStats.omitted.map((entry) => ({
            id: entry.id,
            reason: entry.reason,
            ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
            ...(entry.tags !== undefined ? { tags: sanitizeAuditTags(entry.tags) } : {}),
          })),
          budgets: {
            digest: auditBudget(settings.digest.tokenBudget, outcome.value.tokens),
            hints: auditBudget(settings.digest.hintBudget, digestStats.hint.tokens),
          },
          sourceLoad: { ok: true, count: digestStats.candidates },
          limits: { topK: settings.digest.topK, budgets: { digest: settings.digest.tokenBudget, hints: settings.digest.hintBudget } },
          scopes: scopes !== undefined ? [...scopes] : undefined,
        }))
      }
    } else if (step === 1) {
      stage(auditBase('digest', { kind: 'evaluation', stage: 'skipped', outcome: 'skipped', reasonCode: 'disabled' }))
    }

    // 规则段：只做一次渲染，并把同一份结果交给系统提示（若宿主先跑 pre-step 再 assemble）。
    if (step === 1) {
      if (!settings.rules.enabled) {
        stage(auditBase('rules', { kind: 'evaluation', stage: 'skipped', outcome: 'skipped', reasonCode: 'disabled' }))
      } else if (!systemPromptReady) {
        stage(auditBase('rules', { kind: 'evaluation', stage: 'skipped', outcome: 'skipped', reasonCode: 'system_prompt_unavailable' }))
      } else {
        const promptScopes = promptScopesFor(memory, agent)
        const rendered = renderRulesFor(memory, promptScopes, settings.rules, agent)
        if (!rendered.ok) {
          stage(auditBase('rules', {
            kind: 'evaluation', stage: 'source_load', outcome: 'failed', reasonCode: rendered.errorCode,
            scopes: promptScopes,
            error: { stage: 'source_load', code: rendered.errorCode },
          }))
        } else {
          if (sessionId !== undefined) rulesCache.set(sessionId, { at: Date.now(), scopes: promptScopes, render: rendered.render })
          // 规则正文已经进入系统提示常驻段；写进会话注入状态后,recall 不会再
          // 把同一条规则当"新记忆"重复塞进对话消息。
          if (sessionId !== undefined && rendered.render.stats.injectedEntries.length > 0) {
            injectionState.markContent(sessionId, rendered.render.stats.injectedEntries)
          }
          const rulesStats = rendered.render.stats
          const rulesOutcome = rulesStats.candidates === 0 ? 'skipped' : rulesStats.injected === 0 ? 'partial' : 'success'
          const rulesReason = rulesStats.candidates === 0 ? 'no_candidates' : rulesStats.injected === 0 ? 'all_omitted' : 'system_prompt_shared_render'
          // 审计记「这段规则进系统提示时的形态」：与 section 回调同一份带前缀文本。
          const injectedRules = markAutoInjected(rendered.render.text)
          stage(auditBase('rules', {
            kind: 'evaluation', stage: 'rendered', outcome: rulesOutcome, reasonCode: rulesReason,
            scopes: promptScopes,
            candidates: rulesStats.candidates,
            selected: {
              contentIds: rulesStats.injectedIds,
              hintIds: [],
              count: rulesStats.injected,
            },
            omitted: rulesStats.omitted.map((entry) => ({ id: entry.id, reason: entry.reason })),
            budgets: { rules: auditBudget(settings.rules.tokenBudget, rendered.render.tokens) },
            limits: { maxItems: settings.rules.maxItems, budgets: { rules: settings.rules.tokenBudget } },
            rules: {
              active: rulesStats.active,
              injected: rulesStats.injected,
              mandatory: rulesStats.mandatory,
              mandatoryInjected: rulesStats.mandatoryInjected,
              mandatoryOmitted: rulesStats.mandatoryOmitted,
              injectedIds: rulesStats.injectedIds,
              omittedIds: rulesStats.omittedIds,
            },
            delivery: { status: 'unknown', appended: null, textChars: injectedRules.length, textHash: hashAuditText(injectedRules) },
          }))
        }
      }
    }

    // 策略段是常量系统提示；只记录它存在，不声称“模型读了”。
    if (step === 1) {
      if (settings.policy.enabled) {
        // 策略段现在可改：审计记生效文本，不记内置常量。
        const text = markAutoInjected(policyText())
        stage(auditBase('policy', {
          kind: 'evaluation', stage: 'system_prompt', outcome: 'success', reasonCode: 'constant_text',
          delivery: { status: 'unknown', appended: null, textChars: text.length, textHash: hashAuditText(text) },
        }))
      } else {
        stage(auditBase('policy', { kind: 'evaluation', stage: 'skipped', outcome: 'skipped', reasonCode: 'disabled' }))
      }
    }

    // 行为信号优先:发布/推送/失败事件触发定向查询;没有信号才走普通用户消息召回。
    // 同一轮普通 query 已处理过时跳过重复检索(去重状态仍会兜底)。
    const skipNormalRecall = usableSignal === undefined && step > 1 && sessionId !== undefined
      && userQuery !== '' && injectionState.lastQueryOf(sessionId) === userQuery
    if (!settings.recall.enabled) {
      if (step === 1) {
        stage(auditBase('recall', {
          kind: 'evaluation', stage: 'skipped', outcome: 'skipped', reasonCode: 'disabled',
          ...(userQueryField !== undefined ? { query: userQueryField } : {}),
        }))
      }
    } else if (usableSignal === undefined && userQuery === '') {
      stage(auditBase('recall', {
        kind: 'evaluation', stage: 'skipped', outcome: 'skipped', reasonCode: 'no_query',
      }))
    } else if (skipNormalRecall) {
      stage(auditBase('recall', {
        kind: 'evaluation', stage: 'skipped', outcome: 'skipped', reasonCode: 'same_query_dedup',
        ...(userQueryField !== undefined ? { query: userQueryField } : {}),
      }))
    } else {
      const recallScopes = usableSignal === undefined ? scopes : autoScopes
      const recallExclude = usableSignal === undefined ? exclude : excludeAuto
      if (usableSignal !== undefined && sessionId !== undefined) {
        signalRecallTurn.set(sessionId, {
          turn: turnKey,
          key: usableSignal.key,
          ...(usableSignal.tag !== undefined ? { tag: usableSignal.tag } : {}),
          query: usableSignal.query,
        })
      }
      const recall = await injector.maybeInjectDetailed(
        {
          messages: input.messages as never,
          signal: input.signal,
          ...(recallScopes !== undefined ? { scopes: recallScopes } : {}),
          ...(visibleKinds !== undefined ? { kinds: visibleKinds } : {}),
          ...(sessionId !== undefined ? { sessionId } : {}),
        },
        { messages: decision.messages as never },
        {
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(usableSignal !== undefined ? { query: usableSignal.query, trigger: usableSignal.reason, force: true } : { trigger: 'turn_start' }),
          ...(usableSignal?.tag ? { tag: usableSignal.tag, requireTag: true } : {}),
          excludeIds: recallExclude,
        },
      )
      if (recall?.text) {
        parts.push(recall.text)
        messageChannels.add('recall')
      }
      if (recall !== undefined) {
        const queryField = sanitizeAuditText(recall.query)
        const omitted = recall.omitted.map((entry) => ({ id: entry.id, reason: entry.reason }))
        const failed = !recall.retrieval.ok
        const outcome = failed ? 'failed'
          : recall.text !== undefined ? (omitted.length > 0 ? 'partial' : 'success')
            : omitted.length > 0 ? 'partial' : 'skipped'
        const reasonCode = failed ? 'retrieval_failed'
          : recall.text !== undefined ? (omitted.length > 0 ? 'injected_partial' : 'injected')
            : omitted.length > 0 ? 'all_omitted'
              : recall.dedupSkipped > 0 ? 'deduped'
                : 'no_candidates'
        stage(auditBase('recall', {
          kind: 'evaluation', stage: 'searched', outcome, reasonCode,
          trigger: usableSignal?.reason ?? 'turn_start',
          ...(usableSignal !== undefined ? { phase: usableSignal.phase } : {}),
          ...(usableSignal?.callId !== undefined ? { operationId: usableSignal.callId } : {}),
          ...(queryField !== undefined ? { query: queryField } : {}),
          candidates: recall.candidates,
          filter: {
            rawHits: recall.rawHits ?? recall.retrieval.count,
            tagFiltered: recall.tagFiltered ?? 0,
            supersededExcluded: recall.supersededExcluded ?? 0,
            candidates: recall.candidates,
          },
          selected: {
            contentIds: recall.ids,
            hintIds: [],
            newlyAddedIds: recall.newlyAddedIds ?? [],
            count: recall.ids.length,
          },
          omitted,
          dedup: {
            skipped: recall.dedupSkipped,
            updated: recall.updated.length,
            lastTextSame: recall.lastTextSame === true,
            ...(recall.dedupIds !== undefined ? { ids: recall.dedupIds } : {}),
          },
          budgets: { recall: auditBudget(settings.recall.tokenBudget, recall.tokens) },
          retrieval: {
            ok: recall.retrieval.ok,
            count: recall.retrieval.count,
            ...(recall.retrieval.errorCode !== undefined ? { errorCode: recall.retrieval.errorCode } : {}),
          },
          ...(recallScopes !== undefined ? { scopes: [...recallScopes] } : {}),
          limits: { topK: settings.recall.topK, maxQueryChars: settings.autoRecall.maxQueryChars },
          ...(usableSignal !== undefined
            ? { signal: { key: usableSignal.key, reason: usableSignal.reason, ...(usableSignal.errorClass ? { errorClass: usableSignal.errorClass } : {}), ...(usableSignal.tool ? { tool: usableSignal.tool } : {}), ...(usableSignal.tag ? { tag: usableSignal.tag } : {}), ...(usableSignal.source ? { source: usableSignal.source } : {}), ...(usableSignal.callId ? { callId: usableSignal.callId } : {}) } }
            : {}),
        }))
      }
    }

    // 0.60.2：所有自动注入的上下文消息在**唯一出口**统一包一次来源标记。
    // parts 里各通道仍保持纯文本（renderDigest / renderRecallBlock / 规则增量 /
    // 权限通知都是纯函数，还被历史解析与会话级 lastText 去重共用），前缀只加在
    // 真正交给宿主的整条消息上，所以一条消息里有几段内容也只出现一次。
    const text = markAutoInjected(parts.join('\n\n'))
    const channels = [...messageChannels]
    const writeDelivery = (status: 'appended' | 'suppressed' | 'rejected' | 'not_attempted' | 'unknown', appended: boolean | null, suppressedBy?: 'dedup' | 'malformed' | 'empty'): void => {
      for (const entry of staged) audit.record(entry)
      if (staged.length === 0 && text === '') return
      const outcome = status === 'appended' ? 'success'
        : status === 'rejected' ? 'failed'
          : status === 'unknown' ? 'unknown' : 'skipped'
      recordAudit({
        ...(sessionId !== undefined ? { sessionId } : {}),
        step,
        kind: 'delivery',
        channel: 'lifecycle',
        stage: status === 'unknown' ? 'delivery_prepared' : 'delivery',
        outcome,
        reasonCode: status === 'appended' ? 'appended'
          : status === 'suppressed' ? 'duplicate_message'
            : status === 'rejected' ? 'malformed_message'
              : status === 'unknown' ? 'prepared' : 'empty',
        ...(channels.length > 0 ? { channels } : {}),
        delivery: {
          status,
          appended,
          ...(suppressedBy !== undefined ? { suppressedBy } : {}),
          ...(text !== '' ? { textChars: text.length, textHash: hashAuditText(text) } : {}),
        },
      })
    }

    if (!text) {
      writeDelivery('not_attempted', false, 'empty')
      return decision
    }
    // 幂等:同一段内容已经在 decision 里(另一个激活实例放进去的),不再追加。
    // 宿主把 entry 应用两次时,两个注入器会各自注入一条逐字相同的消息。
    if (hasRecallMessage(decision.messages as never, text)) {
      writeDelivery('suppressed', false, 'dedup')
      return decision
    }
    const message = createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'memory', form: 'recall' },
    })
    // Last-resort guard: a malformed message aborts the whole turn downstream
    // (consumers read message.source.kind), so never publish one.
    if (!isWellFormedMessage(message)) {
      writeDelivery('rejected', false, 'malformed')
      return decision
    }
    // 宿主没有向 middleware 回执“消息已被接受”：这里只能证明已通过本地保护并
    // 放进 decision，不能证明宿主最终采纳。按方案口径记 unknown，不乐观推断 appended。
    writeDelivery('unknown', null)
    return { ...decision, messages: [...decision.messages, message] }
  }, { prepend: true })
}

const VALID_BLOCK_TYPES = new Set(['text', 'reasoning', 'image', 'file', 'tool-call', 'tool-addition', 'tool-removal'])

/** Structural check against the host Message contract (id/role/content/source.kind). */
function isWellFormedMessage(message: unknown): boolean {
  const m = message as { id?: unknown; role?: unknown; content?: unknown; source?: unknown } | undefined
  if (!m || typeof m.id !== 'string' || typeof m.role !== 'string') return false
  if (!Array.isArray(m.content) || m.content.length === 0) return false
  if (!m.content.every((block) => typeof (block as { type?: unknown })?.type === 'string' && VALID_BLOCK_TYPES.has((block as { type: string }).type))) return false
  const source = m.source as { kind?: unknown } | undefined
  return typeof source?.kind === 'string'
}
