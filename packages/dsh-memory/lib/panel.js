/**
 * dsh-memory-panel — 服务端(entry)。
 *
 * 架构照抄 dsh-meme 的铁律(2026-10-10 crash 的教训):
 *   - 不导出 inject:一切服务 ctx.get() 被动获取,缺谁就降级跳过,
 *     绝不让 fiber 进入 FAILED(desktop fail-loud,一个 entry 失败=整个应用起不来);
 *   - 路由注册 try/catch:冲突则复用/记日志,不抛;
 *   - apply 整体兜底 catch:任何意外都不允许向外抛。
 *
 * 提供管理员 API(前缀路由 /memory/api):
 *   GET  /status    各 scope 记录数 + 待嵌入数 + 展示标签 + 用途描述(0.28.0)
 *   POST /scope-meta {scope, description?, name?}  编辑作用域用途 / 别名(0.29.0)
 *   GET  /records   ?scope=&q=  枚举/过滤记录
 *   GET  /search    ?scope=&q=&topK=  语义检索(向量 + 词法,provider 排序)
 *   POST /update    {id, content?, kind?, importance?, tags?, triggers?, expiresAt?/ttlMs?}
 *                   → 新建一条修正版(supersedes=id),旧记录保留(0.23.0)
 *   POST /delete    {id}
 * scope 惰性加载是同步的(store.peek(),**读路径不创建**),无需 ready 门。内容编辑会作废旧
 * 向量并加入 embedPending,由 provider 的回填队列重新嵌入。
 *
 * 安全(每个路由都过 refuseRequest,见下):
 *   注册在裸 webServer 上的路由**既不在宿主的 /api 围栏之后,也不在浏览器登录
 *   之后** —— 宿主的围栏是一个给别的路由主动调用的服务方法(connection.requestRejection),
 *   不是自动套上的中间件(dsh-market #603 的结论:裸 webServer 路由在登录开启时
 *   可被无 session 调用 = 任意代码执行)。这里的读接口能读出全部记忆,写接口能改写、
 *   删除、清空,还能拉起/卸载向量服务,所以必须自己问一次。
 */
// scope 规范化与 provider 共用同一份实现。路径按**源码树位置**写:构建脚本的改写表
// 会把它落成产物里的 `../provider/scope.js`(`lib/panel.js` → `lib/provider/scope.js`),
// 在源码树里同一路径直接命中 source/memory-local/src —— 测试与真实加载都能解析。
import { normalizeScopeInput, resolveCurrentScopes, scopeDisplayName, sessionShortId } from './provider/scope.js'
// 内置默认提示词（0.60.0）：设置里这些字段默认是空串（= 用默认），面板「填入默认
// 提示词」按钮需要拿到默认长什么样，所以由服务端把同一份常量发给前端，避免两处
// 各写一份文案然后慢慢漂移。
import { BUILTIN_PROMPTS } from './provider/inject-prompts.js'
import { readFileSync } from 'node:fs'


/**
 * 「更新卡片」的版本数据源:读随包发布的 CHANGELOG.md(构建脚本把它放进包根)。
 * 路径有两套:源码树里本文件在 source/memory-panel/lib/,CHANGELOG 在仓库根(../../);
 * 产物里本文件在 lib/panel.js,CHANGELOG 在包根(../)。两处都试,谁存在用谁。
 */
const CHANGELOG_URLS = [
  new URL('../CHANGELOG.md', import.meta.url),       // 产物 lib/panel.js → 包根
  new URL('../../../CHANGELOG.md', import.meta.url), // 源码 source/memory-panel/lib/ → 仓库根
  new URL('../../CHANGELOG.md', import.meta.url),    // 其它布局兜底
]

/**
 * 把 CHANGELOG.md 解析成面板要的 `{ version, releases }`。
 * 规整格式:`## <版本> — <标题>` 起一段,段内 `- **要点**：说明` 为条目(可带子项)。
 * 分类按关键词:**修复** → fixed,其余(新增/加/feat) → added,完成事项 → done。
 * 解析失败一律降级为空,面板绝不因为读不到更新日志而报错。
 *
 * 0.58.0:每个 release 额外带 `body` —— 该版本整段原文(含子项、续行、正文段落)。
 * 列表接口只发 items(够画卡片),点版本标题时再按需取 body 画「完整更新内容」弹窗,
 * 免得每次打开面板都多传两百多 KB 原文。
 */
function parseChangelog(text) {
  const releases = []
  let current = null
  for (const line of String(text).split(/\r?\n/)) {
    const heading = /^##\s+(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\s*[—–-]\s*(.+?)\s*$/.exec(line)
    if (heading) {
      current = { version: heading[1], title: heading[2], items: [], lines: [] }
      releases.push(current)
      continue
    }
    if (!current) continue
    current.lines.push(line)
    const item = /^\s*-\s+\*\*(.+?)\*\*\s*(?:[：:]|[—–-]\s*)?\s*(.*)$/.exec(line)
    if (!item) continue
    const title = item[1].trim()
    const detail = item[2].trim()
    const both = `${title} ${detail}`
    const kind = /修复|修掉|fix|hotfix/i.test(both)
      ? 'fixed'
      : /完成|done|改进|优化|调整|移除|去掉/i.test(both)
        ? 'done'
        : 'added'
    current.items.push({ kind, title, detail })
  }
  for (const release of releases) {
    release.body = release.lines.join('\n').replace(/^\s*\n+/, '').replace(/\s+$/, '')
    delete release.lines
  }
  return { version: releases[0]?.version ?? '', releases }
}

/**
 * 列表口径:去掉每个版本的 `body`。面板卡片只需要 version / title / items。
 */
function changelogIndex(changelog) {
  return {
    version: changelog.version,
    releases: changelog.releases.map((release) => ({
      version: release.version,
      title: release.title,
      items: release.items,
    })),
  }
}

let changelogCache
function readChangelog() {
  if (changelogCache !== undefined) return changelogCache
  let result = { version: '', releases: [] }
  for (const url of CHANGELOG_URLS) {
    try {
      result = parseChangelog(readFileSync(url, 'utf8'))
      break
    } catch { /* 换下一个候选路径 */ }
  }
  changelogCache = result
  return result
}

function writeJson(res, body, status = 200) {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  } catch { /* 客户端已断开 */ }
}

/** provider 侧的"调用方输入有问题"错误码 → 400;其余未标注的仍算 500。 */
const CLIENT_ERROR_CODES = new Set([
  'SCOPE_INVALID', 'SCOPE_DISABLED', 'CONTENT_EMPTY', 'CONTENT_TOO_LONG',
  'SECRET_DETECTED', 'IMPORT_INVALID', 'IMPORT_TOO_LARGE', 'KIND_INVALID',
  'QUERY_EMPTY', 'QUERY_INVALID', 'SESSION_REQUIRED', 'SCOPE_EMPTY', 'SCOPE_NOT_VISIBLE',
  // 0.29.0：作用域用途 / 别名的编辑错误（名字非法 / 重名 / 不支持 / 用途过长）
  'SCOPE_NAME_INVALID', 'SCOPE_NAME_TAKEN', 'SCOPE_NAME_UNSUPPORTED', 'SCOPE_DESCRIPTION_TOO_LONG',
  // 0.32.0：归档 / 屏蔽（归档不可写、屏蔽后不可写；解除是显式操作）
  'SCOPE_ARCHIVED', 'SCOPE_NOT_ARCHIVABLE', 'SCOPE_BLOCKED',
])

function writeError(res, error) {
  const code = typeof error?.code === 'string' ? error.code : 'internal'
  const status = Number(error?.status) || (CLIENT_ERROR_CODES.has(code) ? 400 : code === 'SCOPE_LIMIT' ? 409 : 500)
  writeJson(res, { ok: false, error: { code, message: error?.message || String(error) } }, status)
}

class ApiError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** 只认本机权威(loopback),没有宿主围栏时的兜底。 */
const LOOPBACK_AUTHORITY = /^(?:127(?:\.\d{1,3}){3}|\[::1\]|::1|localhost)(?::\d+)?$/i

/** 请求头里的 Host,小写归一;缺失返回空串。 */
function hostHeader(req) {
  const value = req?.headers?.host
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/** 部署自己声明的权威(宿主 connection 的 trustedHosts);拿不到就空数组。 */
function trustedAuthorities(ctx) {
  try {
    const connection = ctx?.get?.('connection')
    return Array.isArray(connection?.trustedHosts)
      ? connection.trustedHosts.filter((entry) => typeof entry === 'string').map((entry) => entry.toLowerCase())
      : []
  } catch {
    return []
  }
}

/**
 * 该不该拒绝这个请求。
 *
 * 两层,顺序有讲究:
 *  1. 宿主发布了 connection.requestRejection 时**以它为准** —— 它同时含 Host/Origin
 *     围栏(防 DNS rebinding 与跨站调用)与浏览器登录(login-token cookie)。
 *     围栏自己抛错时返回 403:抛错意味着"什么都没放行",此处失败关闭,不能放行。
 *  2. 旧宿主没有这个服务时自己来:Host 必须是 loopback 或宿主声明的权威,
 *     sec-fetch-site 不得是 cross-site,带 Origin 就必须与 Host 相等。
 *     (注意 content-type: text/plain 也能携带合法 JSON 体且不触发预检,
 *      所以"要求 JSON 体"挡不住跨站 —— 承重的是 Host/Origin 这一层。)
 *
 * @returns 需要拒绝时返回状态码(401 未登录 / 403 不受信任),否则 undefined。
 */
export function refuseRequest(ctx, req) {
  let connection
  try { connection = ctx?.get?.('connection') } catch { connection = undefined }
  const gate = connection?.requestRejection
  if (typeof gate === 'function') {
    try {
      const status = gate.call(connection, req)
      return typeof status === 'number' ? status : undefined
    } catch {
      return 403
    }
  }
  const host = hostHeader(req)
  if (host === '') return 403
  if (!LOOPBACK_AUTHORITY.test(host) && !trustedAuthorities(ctx).includes(host)) return 403
  if (String(req?.headers?.['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return 403
  const origin = req?.headers?.origin
  if (origin !== undefined) {
    try {
      if (new URL(String(origin)).host.toLowerCase() !== host) return 403
    } catch {
      return 403
    }
  }
  return undefined
}

/** 拒绝时的响应体:给人话,不说内部概念。 */
function writeRefusal(res, status) {
  writeJson(res, {
    ok: false,
    error: {
      code: status === 401 ? 'LOGIN_REQUIRED' : 'UNTRUSTED_REQUEST',
      message: status === 401
        ? '需要先登录 DSH:请重新打开启动时打印的那个网址。'
        : '这个请求来自不受信任的来源,已拒绝。',
    },
  }, status)
}

async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw.length > 0 ? JSON.parse(raw) : {}
}

/**
 * scope 键 → **不需要查宿主服务**的展示名(带类型前缀)。
 *   global        → `global:全局`
 *   project:<cwd> → `project:<cwd>`
 *   session:<id>  → `session:session-1a2b3c4d`(会话 id 前 16 位)
 *   自定义         → `custom:<名字>`(自定义 scope 的键本身没有前缀,靠类型补)
 *
 * 细节都有两处坑:①会话 id 以 `session-` 开头(正好 8 个字符),取 8 位会让所有会话
 * 作用域都显示成同一个名字,所以取 16 位;②自定义作用域与 global 的键天然不带前缀,
 * 必须按类型补 —— 规则集中在 provider 的 scopeDisplayName。
 */
function fallbackScopeLabel(scope) {
  return scopeDisplayName(scope)
}

/**
 * scope 键 → 展示名。在 fallback 之上多一步:会话 scope 尽力取会话标题
 * (宿主 `sessionTitle` 服务的 `get(session)` → `{ title }`,见 @deepseek-ai/dsh-session-title)。
 * 所有宿主服务访问都在 try/catch 里:面板绝不能因为拿不到标题而失败。
 *
 * 带标题时形如 `session:1a2b3c4d(修层级)` —— 类型前缀 + 短 id 在前,会话名称放括号里。
 * 用户口径(0.42.0):会话名称要显示在括号内,而不是让短 id 当名字。短 id 仍保留在最前面
 * (可复制、能区分同名会话),只是退居定位符而不是展示主体。
 */
function scopeLabel(ctx, scope) {
  if (!scope.startsWith('session:')) return scopeDisplayName(scope)
  const id = scope.slice('session:'.length)
  const short = sessionShortId(id)
  try {
    const session = ctx?.get?.('sessions')?.get?.(id)
    if (session !== undefined) {
      const title = ctx.get('sessionTitle')?.get?.(session)?.title
      if (typeof title === 'string' && title.length > 0) return scopeDisplayName(scope, `${short}(${title})`)
    }
  } catch { /* 标题是尽力而为 */ }
  return scopeDisplayName(scope)
}

/** 会话 scope 查标题的上限:标题要读会话事件日志,scope 多了它就成了 /status 的大头。 */
const TITLE_LOOKUP_LIMIT = 50
/** discovery(读每个 scope 文件的第一条记录)结果的缓存时长。 */
const DISCOVER_CACHE_MS = 3000
/** 每个 memory 服务的发现缓存。面板看不到进程数,所以按服务实例各存一份。 */
const discoveryCache = new WeakMap()

/**
 * 发现磁盘上的 scope,3 秒内只做一次。
 * 面板每个请求都想要一份完整清单(别的进程写下的 scope 也要看得见),而 discovery 要
 * 读每个文件的第一条记录 —— 没有缓存的话刷新一下就是一次全目录扫描。
 */
function discoverScopes(memory, store) {
  const now = Date.now()
  const cached = discoveryCache.get(memory)
  if (cached !== undefined && now - cached.at < DISCOVER_CACHE_MS) return
  discoveryCache.set(memory, { at: now })
  try {
    if (typeof memory.discoverScopes === 'function') memory.discoverScopes()
    else store.loadDiscovered?.()
  } catch { /* discovery is best-effort */ }
}

function wireRecord(rec, scopeStore, supersededBy = null, contradictedBy = null) {
  return {
    id: rec.id,
    scope: rec.scope,
    kind: rec.kind,
    content: rec.content,
    tags: rec.tags ?? [],
    importance: rec.importance,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    accessCount: rec.accessCount ?? 0,
    supersededBy,
    supersedes: rec.supersedes ?? null,
    // 0.53.0：冲突关系（正向 id 列表 + 反向"被谁标记"）。
    contradicts: Array.isArray(rec.contradicts) ? rec.contradicts : [],
    contradictedBy,
    triggers: rec.triggers ?? [],
    expiredAt: rec.expiredAt ?? null,
    expired: rec.expiredAt !== undefined && rec.expiredAt < Date.now(),
    embedded: !scopeStore.embedPending.has(rec.id) && scopeStore.vectors.has(rec.id),
  }
}

/**
 * 全局反查 "旧记录 id → 修正它的新记录 id"。
 *
 * supersedes 记在**新记录**上,且 0.36.0 起支持跨作用域(global 的修正版能修正
 * project / 自定义作用域里的旧记录)。所以反查必须扫**所有已加载 scope**,不能
 * 只看旧记录自己所在的那个 store —— 否则跨作用域修正的旧记录永远拿不到
 * supersededBy,面板就不显示"已被修正"徽标、也不被默认筛选隐藏。
 * 只读扫描:peek 不创建 scope,失败时退回空 map,绝不让面板展示因此中断。
 */
function buildCorrectedByMap(store) {
  const correctedBy = new Map()
  try {
    for (const scopeStore of store.allScopes()) {
      for (const rec of scopeStore.records.values()) {
        const value = rec.supersedes
        if (typeof value === 'string' && value !== '') correctedBy.set(value, rec.id)
        else if (Array.isArray(value)) for (const id of value) if (typeof id === 'string' && id !== '') correctedBy.set(id, rec.id)
      }
    }
  } catch { /* 反查是展示增强:拿不到就当没有修正关系,不影响记录枚举 */ }
  return correctedBy
}

/** 0.53.0：全局反查「目标 id → 把它标记为冲突的记录 id[]」。 */
function buildContradictedByMap(store) {
  const out = new Map()
  try {
    for (const scopeStore of store.allScopes()) {
      for (const rec of scopeStore.records.values()) {
        if (!Array.isArray(rec.contradicts)) continue
        for (const id of rec.contradicts) {
          if (typeof id !== 'string' || id === '') continue
          if (!out.has(id)) out.set(id, [])
          if (!out.get(id).includes(rec.id)) out.get(id).push(rec.id)
        }
      }
    }
  } catch { /* 展示增强，失败不影响记录枚举 */ }
  return out
}

function collectScope(scopeStore, correctedBy = new Map(), contradictedBy = new Map()) {
  // supersedes 是"新记录 → 旧记录"的指向;全局反查一次,给旧记录标上"已被修正"。
  const out = []
  for (const rec of scopeStore.records.values()) {
    out.push(wireRecord(rec, scopeStore, correctedBy.get(rec.id) ?? null, contradictedBy.get(rec.id) ?? null))
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 审计时间参数：Unix ms 或可解析的 ISO 字符串。 */
function parseAuditTime(value, name) {
  if (value === null || value === undefined || value === '') return undefined
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric
  const parsed = Date.parse(value)
  if (Number.isFinite(parsed)) return parsed
  throw new ApiError(400, 'AUDIT_QUERY_INVALID', `${name} 必须是毫秒时间戳或 ISO 时间`)
}

/** 面板查询参数 → audit sink 的 AuditListQuery。 */
const AUDIT_CHANNELS = new Set(['digest', 'recall', 'rules', 'rules_delta', 'policy', 'nudge', 'signal', 'lifecycle'])
const AUDIT_OUTCOMES = new Set(['success', 'failed', 'skipped', 'partial', 'unknown'])
function parseAuditQuery(url) {
  const text = (name) => {
    const value = url.searchParams.get(name)
    const trimmed = value === null ? '' : value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  const limitRaw = text('limit')
  let limit
  if (limitRaw !== undefined) {
    if (!/^\d+$/.test(limitRaw)) throw new ApiError(400, 'AUDIT_QUERY_INVALID', 'limit 必须是 1..200 的整数')
    limit = Number(limitRaw)
    if (limit < 1 || limit > 200) throw new ApiError(400, 'AUDIT_QUERY_INVALID', 'limit 必须在 1..200 之间')
  }
  const cursor = text('cursor')
  if (cursor !== undefined && !/^\d+$/.test(cursor)) {
    throw new ApiError(400, 'AUDIT_CURSOR_INVALID', 'cursor 必须是 seq 数字')
  }
  const channel = text('channel')
  if (channel !== undefined && !AUDIT_CHANNELS.has(channel)) {
    throw new ApiError(400, 'AUDIT_QUERY_INVALID', `未知 channel: ${channel}`)
  }
  const outcome = text('outcome')
  if (outcome !== undefined && !AUDIT_OUTCOMES.has(outcome)) {
    throw new ApiError(400, 'AUDIT_QUERY_INVALID', `未知 outcome: ${outcome}`)
  }
  const since = parseAuditTime(text('since'), 'since')
  const until = parseAuditTime(text('until'), 'until')
  if (since !== undefined && until !== undefined && since > until) {
    throw new ApiError(400, 'AUDIT_QUERY_INVALID', 'since 不能晚于 until')
  }
  return {
    ...(text('session') !== undefined ? { sessionId: text('session') } : {}),
    ...(text('trace') !== undefined ? { traceId: text('trace') } : {}),
    ...(text('operation') !== undefined ? { operationId: text('operation') } : {}),
    ...(text('memory') !== undefined ? { memoryId: text('memory') } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(text('trigger') !== undefined ? { trigger: text('trigger') } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(url.searchParams.get('problem') === '1' ? { problem: true } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  }
}

function publicAuditQuery(query) {
  return {
    ...(query.sessionId !== undefined ? { sessionId: query.sessionId } : {}),
    ...(query.traceId !== undefined ? { traceId: query.traceId } : {}),
    ...(query.operationId !== undefined ? { operationId: query.operationId } : {}),
    ...(query.memoryId !== undefined ? { memoryId: query.memoryId } : {}),
    ...(query.channel !== undefined ? { channel: query.channel } : {}),
    ...(query.trigger !== undefined ? { trigger: query.trigger } : {}),
    ...(query.outcome !== undefined ? { outcome: query.outcome } : {}),
    ...(query.problem === true ? { problem: true } : {}),
    ...(query.since !== undefined ? { since: query.since } : {}),
    ...(query.until !== undefined ? { until: query.until } : {}),
    limit: query.limit ?? 50,
    ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    scope: query.sessionId !== undefined ? 'session' : 'all',
  }
}

function emptyAuditStats() {
  return {
    entries: 0, capacity: 0, perSessionCapacity: 0, dropped: 0,
    writeErrors: 0, persistence: 'memory',
  }
}

function auditStats(memory) {
  try {
    const stats = typeof memory?.injectAuditStats === 'function' ? memory.injectAuditStats() : undefined
    return stats && typeof stats === 'object' ? stats : emptyAuditStats()
  } catch {
    return { ...emptyAuditStats(), persistence: 'degraded' }
  }
}

/** 旧 provider 只有 injectAudit(list) 时，在面板侧补最小过滤/分页。 */
function legacyAuditPage(memory, query) {
  const all = (() => {
    try { return typeof memory?.injectAudit === 'function' ? memory.injectAudit(query.sessionId) : [] } catch { return [] }
  })()
  const entries = Array.isArray(all) ? all : []
  const filtered = entries.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false
    if (query.channel !== undefined && entry.channel !== query.channel) return false
    if (query.trigger !== undefined && entry.trigger !== query.trigger) return false
    if (query.outcome !== undefined && entry.outcome !== query.outcome) return false
    if (query.problem === true) {
      const delivery = entry.delivery
      const omitted = Array.isArray(entry.omitted) ? entry.omitted.length : 0
      if (!(entry.outcome === 'failed' || entry.outcome === 'partial' || omitted > 0 || (delivery && delivery.status !== 'appended' && delivery.status !== 'unknown'))) return false
    }
    if (query.memoryId !== undefined) {
      const ids = [
        ...(entry.contentIds ?? []), ...(entry.hintIds ?? []),
        ...((entry.selected && entry.selected.contentIds) ?? []),
        ...((entry.omitted ?? []).map((item) => item.id)),
      ]
      if (!ids.includes(query.memoryId)) return false
    }
    if (query.since !== undefined && !(entry.at >= query.since)) return false
    if (query.until !== undefined && !(entry.at <= query.until)) return false
    return true
  })
  const limit = query.limit ?? 50
  const start = query.cursor === undefined ? 0 : Number(query.cursor)
  const page = filtered.slice(start, start + limit)
  return {
    entries: page,
    total: filtered.length,
    ...(start + limit < filtered.length ? { nextCursor: String(start + limit) } : {}),
    stats: emptyAuditStats(),
  }
}

/**
 * 把一个审计条目的 turn/step 锚点解析成轨迹可直接聚焦的 tool call id。
 *
 * Trajectory 的深链只接受 callId（它的 `toolCallFocus` 就是同一性映射），所以
 * 没有 operationId 的审计事件（摘要/规则等按步注入）需要回到会话事件里找该步
 * 的第一个 `tool/call`。找不到工具调用时不伪造：返回 null，由客户端退化成
 * “只切到轨迹页”。
 *
 * @param ctx - Host 插件上下文。
 * @param query - `{ sessionId, turn?, step?, callId? }`。
 * @returns 锚点结果（永不抛错）。
 */
export function findTrajectoryAnchor(ctx, query) {
  const sessionId = typeof query?.sessionId === 'string' ? query.sessionId.trim() : ''
  if (sessionId === '') return { callId: null, reason: 'session_required' }
  let session
  try { session = ctx?.get?.('sessions')?.get?.(sessionId) } catch { session = undefined }
  if (session === undefined || typeof session?.ownEvents !== 'function') {
    return { callId: null, reason: 'session_unavailable' }
  }
  const turn = typeof query.turn === 'number' ? query.turn : undefined
  const step = typeof query.step === 'number' ? query.step : undefined
  // 已有 callId 时校验它确实属于这个会话，避免把跨会话/伪造 id 送进轨迹。
  const wanted = typeof query.callId === 'string' && query.callId !== '' ? query.callId : undefined
  try {
    for (const event of session.ownEvents()) {
      if (event?.type !== 'tool/call') continue
      const data = event.data ?? {}
      if (turn !== undefined && data.turn !== turn) continue
      if (step !== undefined && data.step !== step) continue
      const callId = typeof data.callId === 'string' ? data.callId : undefined
      if (callId === undefined) continue
      if (wanted !== undefined && callId !== wanted) continue
      return {
        callId,
        tool: typeof data.name === 'string' ? data.name : undefined,
        turn: typeof data.turn === 'number' ? data.turn : undefined,
        step: typeof data.step === 'number' ? data.step : undefined,
        reason: wanted !== undefined ? 'operation' : 'step_tool',
      }
    }
  } catch { /* 事件窗口读取失败：按找不到处理 */ }
  return { callId: null, reason: wanted !== undefined ? 'operation_not_found' : 'no_tool_in_step' }
}

function auditPage(memory, query) {  if (memory === undefined || memory === null) {
    throw new ApiError(503, 'AUDIT_UNAVAILABLE', 'memory provider 未加载')
  }
  try {
    if (typeof memory.injectAuditPage === 'function') {
      const page = memory.injectAuditPage(query)
      if (page && typeof page === 'object' && Array.isArray(page.entries)) {
        return {
          entries: page.entries,
          total: typeof page.total === 'number' ? page.total : page.entries.length,
          ...(typeof page.nextCursor === 'string' ? { nextCursor: page.nextCursor } : {}),
          stats: page.stats && typeof page.stats === 'object' ? page.stats : emptyAuditStats(),
        }
      }
    }
    if (typeof memory.injectAudit === 'function') return legacyAuditPage(memory, query)
    throw new ApiError(503, 'AUDIT_UNAVAILABLE', 'provider 未提供注入审计接口（请升级 @restregular/dsh-memory）')
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error && typeof error.code === 'string' && error.code.startsWith('AUDIT_')) {
      throw new ApiError(400, error.code, error.message || '审计查询参数无效')
    }
    throw error
  }
}

/** 导出：按当前筛选循环取页（上限 200/页，最多 50 页 = 10000 条）。 */
function collectAuditEntries(memory, query) {
  const out = []
  let cursor
  for (let i = 0; i < 50; i++) {
    const page = auditPage(memory, { ...query, ...(cursor !== undefined ? { cursor } : {}), limit: 200 })
    out.push(...page.entries)
    if (page.nextCursor === undefined) break
    cursor = page.nextCursor
  }
  return out
}

/** scope 选择 → 实际存在的 ScopeStore(读路径只用 peek,绝不通过 store.scope() 创建)。 */
function selectedStores(store, selection) {
  if (selection === null) return store.allScopes()
  return (Array.isArray(selection) ? selection : [selection])
    .map((s) => store.peek(s))
    .filter((s) => s !== undefined)
}

/**
 * 面板的 scope 参数 → 要看的 scope 集合。
 *   null      = 全部作用域
 *   string[]  = 规范化后的 scope 键(current-session / current-project 由 provider 解析)
 * 非法输入抛 400,合法但不存在的 scope 由 selectedStores 自然过滤成空集合。
 */
function resolveScopeSelection(memory, rawScope) {
  if (rawScope === null || rawScope === undefined || rawScope.trim() === '') return null
  const normalized = normalizeScopeInput(rawScope)
  if (!normalized.ok) throw new ApiError(400, normalized.code, normalized.message)
  if (normalized.kind === 'all') return null
  if (normalized.kind === 'current-session' || normalized.kind === 'current-project') {
    // 面板不在某个 agent 里:按 provider 的读取集合解析('project' → 当前项目键);
    // 解析不出会话时就退化为全部,而不是报错。
    const refs = typeof memory.resolveReadScopes === 'function' ? memory.resolveReadScopes(undefined) : []
    return refs.length > 0 ? refs : null
  }
  return normalized.scope ?? null
}

/** 面板已知的记忆类型(与工具的 kind enum 一致)。 */
/**
 * 会话「记忆可见域」的完整快照:自己的覆盖 + 生效策略 + 可选范围目录。
 *
 * 自己的覆盖(null = 没设置)用于面板上的"恢复默认";effective 用于预选(子 Agent
 * 会话会继承父会话的覆盖);defaults 是"没有显式覆盖时 Agent 实际会读的集合",
 * 首次打开面板时按它预选,而不是显示成什么都没选。
 *
 * 0.19.1 起不再支持按记忆类型收窄:目录只返回 scope,不再返回 kinds。
 */
function visibilityPayload(ctx, memory, sessionId) {
  let session
  try { session = ctx.get('sessions')?.get?.(sessionId) } catch { session = undefined }
  const agentLike = { session: session !== undefined ? session : { id: sessionId } }
  const own = typeof memory.sessionVisibility === 'function' ? memory.sessionVisibility(sessionId) : null
  let effective = null
  let inherited = false
  // 0.20.0 起 provider 永远给一份生效策略(没有显式覆盖时是默认策略)。
  // source 告诉面板这份策略是"自己的 / 继承的 / 默认的"。
  let source = own === null ? 'default' : 'explicit'
  try {
    if (typeof memory.visibilityPolicy === 'function') {
      const policy = memory.visibilityPolicy(agentLike)
      if (policy !== undefined && policy !== null) {
        effective = policy
        source = policy.source === 'explicit' || policy.source === 'inherited' || policy.source === 'default'
          ? policy.source
          : (own === null ? 'default' : 'explicit')
        inherited = source === 'inherited'
      }
    }
  } catch { /* 可见域是增强;拿不到就只返回自己的覆盖 */ }

  let refs
  try { if (session !== undefined) refs = resolveCurrentScopes({ session }) } catch { refs = undefined }
  // 没有显式覆盖时,面板仍预选"当前默认读取集合"(会话 + 项目 + global + 工作区绑定),
  // 让用户看到 Agent 现在实际能看到什么;保存后才变成显式覆盖。
  let defaults = []
  try {
    const resolved = memory.resolveReadScopes?.(agentLike)
    if (Array.isArray(resolved)) defaults = resolved
  } catch { /* 降级为空 */ }

  // 0.23.0:工作区级绑定 + 每个作用域的 read / write 状态。
  let workspace = null
  let bindings = []
  try {
    if (typeof memory.projectKeyFor === 'function') workspace = memory.projectKeyFor(agentLike)
    if (typeof memory.workspaceBindings === 'function') {
      const list = memory.workspaceBindings(agentLike)
      if (Array.isArray(list)) bindings = list
    }
  } catch { /* 绑定是增强;拿不到就按"没有绑定"处理 */ }
  const bound = new Set(bindings)
  const rules = new Map()
  for (const rule of (Array.isArray(effective?.scopes) ? effective.scopes : [])) {
    if (rule && typeof rule.scope === 'string' && !rules.has(rule.scope)) rules.set(rule.scope, rule)
  }

  const stats = typeof memory.scopeStats === 'function' ? memory.scopeStats() : []
  const byScope = new Map()
  for (const item of Array.isArray(stats) ? stats : []) {
    if (item && typeof item.scope === 'string') byScope.set(item.scope, { ...item })
  }
  // 已归档的作用域是会话 / 工作区生命周期状态，不是权限：冻结期间读写与申请
  // 全部无效，恢复后自动复原。把它们列进「记忆权限」浮窗只会让人去勾一个
  // 点了也没用的开关，所以这里直接过滤掉（scopeStats 已透传 archived 标记）。
  // 即使还没有任何记录 / 宿主没给 sessions,也要能把默认集合里的 scope 勾出来。
  const ensure = (scope) => {
    if (typeof scope === 'string' && scope !== '' && !byScope.has(scope)) {
      byScope.set(scope, { scope, records: 0, pendingEmbeds: 0 })
    }
  }
  const sessionScope = refs?.session ?? defaults.find((scope) => scope.startsWith('session:'))
  const projectScope = refs?.project ?? defaults.find((scope) => scope.startsWith('project:'))
  // 默认范围的**基础集合** = 会话 + 项目 + global。它们天然包含在默认范围里,
  // 面板按「已绑定」展示且不可取消;工作区绑定只负责额外并入其它作用域。
  let defaultScopes = []
  try {
    const list = typeof memory.defaultScopes === 'function' ? memory.defaultScopes(agentLike) : undefined
    if (Array.isArray(list)) defaultScopes = list.filter((scope) => typeof scope === 'string' && scope !== '')
  } catch { /* 旧 provider:退回下面的本地面包 */ }
  if (defaultScopes.length === 0) {
    defaultScopes = [sessionScope, projectScope, 'global'].filter((scope) => typeof scope === 'string' && scope !== '')
  }
  const defaultBound = new Set(defaultScopes)
  ensure(sessionScope)
  ensure(projectScope)
  ensure('global')
  for (const scope of defaults) ensure(scope)
  for (const scope of bindings) ensure(scope)
  const rank = (scope) => scope === sessionScope ? 0 : scope === projectScope ? 1 : scope === 'global' ? 2 : 3
  const scopes = [...byScope.values()]
    .filter((item) => item.archived !== true)
    .sort((a, b) => rank(a.scope) - rank(b.scope) || String(a.scope).localeCompare(String(b.scope)))
    .map((item) => {
      const rule = rules.get(item.scope)
      return {
        ...item,
        // 别名也带类型前缀:项目别名 → `project:<别名>`,自定义 → `custom:<别名>`。
        label: typeof item.name === 'string' && item.name !== ''
          ? scopeDisplayName(item.scope, item.name)
          : scopeLabel(ctx, item.scope),
        read: rule === undefined ? true : rule.read !== false,
        write: rule === undefined ? true : rule.write !== false,
        // bound = 显式绑定或默认范围自带;defaultBound 告诉客户端这一项不能取消。
        bound: bound.has(item.scope) || defaultBound.has(item.scope),
        defaultBound: defaultBound.has(item.scope),
        bindable: !String(item.scope).startsWith('session:') && !defaultBound.has(item.scope),
      }
    })
  return {
    sessionId,
    override: own,
    effective,
    inherited,
    source,
    defaults,
    defaultScopes,
    workspace,
    bindings: [...bound],
    scopes,
  }
}

/**
 * 校验并规范化「工作区绑定」提交（0.25.13）。
 *
 * `/visibility` 与 `/bindings` 共用同一套规则：只接受**具体作用域键**
 * （不接受 `all` / 当前项目 / 当前会话这类别名），会话作用域不能绑定到工作区
 * （它只属于某一次会话），重复项去重保序。
 *
 * @param rawBindings - 客户端提交的绑定数组（任意值都按非法处理）。
 * @returns 规范化后的作用域键数组。
 */
function normalizeBindings(rawBindings) {
  if (!Array.isArray(rawBindings)) throw new ApiError(400, 'SCOPE_INVALID', 'bindings 必须是字符串数组')
  const bindings = []
  for (const raw of rawBindings) {
    if (typeof raw !== 'string' || raw.trim() === '') throw new ApiError(400, 'SCOPE_INVALID', '绑定项必须是非空字符串')
    const normalized = normalizeScopeInput(raw)
    if (!normalized.ok) throw new ApiError(400, normalized.code, normalized.message)
    if (normalized.kind === 'all' || normalized.kind === 'current-project' || normalized.kind === 'current-session' || normalized.scope === undefined) {
      throw new ApiError(400, 'SCOPE_INVALID', `绑定必须是具体作用域键: ${JSON.stringify(raw)}`)
    }
    if (normalized.scope.startsWith('session:')) {
      throw new ApiError(400, 'SCOPE_INVALID', '会话作用域不能绑定到工作区')
    }
    if (!bindings.includes(normalized.scope)) bindings.push(normalized.scope)
  }
  return bindings
}

/**
 * 面板「记忆权限」的授权快照（0.25.0）。
 *
 * grants 由 Agent 通过 memory_scopes request 申请、用户批准产生；这里只暴露
 * scope / 权限 / 授予时间，不返回任何记忆正文。`inherited` 表示这条授权属于父会话。
 */
function grantsPayload(ctx, memory, sessionId) {
  const list = []
  let grants = []
  try {
    grants = typeof memory.sessionGrants === 'function' ? memory.sessionGrants(sessionId) : []
  } catch { grants = [] }
  for (const grant of Array.isArray(grants) ? grants : []) {
    if (!grant || typeof grant.scope !== 'string' || grant.scope === '') continue
    const permissions = Array.isArray(grant.permissions)
      ? grant.permissions.filter((permission) => permission === 'read' || permission === 'write')
      : []
    if (permissions.length === 0) continue
    const ownerSession = typeof grant.sessionId === 'string' && grant.sessionId !== '' ? grant.sessionId : sessionId
    list.push({
      id: typeof grant.id === 'string' ? grant.id : '',
      scope: grant.scope,
      label: scopeLabel(ctx, grant.scope),
      permissions,
      grantedAt: typeof grant.grantedAt === 'number' ? grant.grantedAt : 0,
      ownerSession,
      inherited: ownerSession !== sessionId,
    })
  }
  list.sort((a, b) => a.grantedAt - b.grantedAt || a.scope.localeCompare(b.scope))
  return { sessionId, grants: list }
}

async function handle(ctx, routePath, req, res) {
  const url = new URL(req.url ?? '/', 'http://dsh.local')
  const path = url.pathname.slice(routePath.length) || '/'
  const method = req.method ?? 'GET'
  // 围栏在最前面:任何路由(读也一样)都先过宿主,再谈记忆。
  const refused = refuseRequest(ctx, req)
  if (refused !== undefined) {
    writeRefusal(res, refused)
    return
  }
  try {
    const memory = ctx.get('memory')
    // 审计路由只依赖注入半边挂载的 sink，不依赖记忆 store；先于 store 检查。
    if (method === 'GET' && path === '/audit') {
      const query = parseAuditQuery(url)
      const value = auditPage(memory, query)
      writeJson(res, { ok: true, value: { ...value, query: publicAuditQuery(query) } })
      return
    }
    if (method === 'GET' && path === '/audit/stats') {
      writeJson(res, { ok: true, value: auditStats(memory) })
      return
    }
    if (method === 'GET' && path === '/anchor') {
      const numeric = (name) => {
        const raw = url.searchParams.get(name)
        if (raw === null || raw.trim() === '') return undefined
        if (!/^-?\d+$/.test(raw.trim())) throw new ApiError(400, 'ANCHOR_QUERY_INVALID', `${name} 必须是整数`)
        return Number(raw)
      }
      const query = {
        sessionId: url.searchParams.get('session') ?? '',
        turn: numeric('turn'),
        step: numeric('step'),
        callId: url.searchParams.get('callId') ?? undefined,
      }
      writeJson(res, { ok: true, value: findTrajectoryAnchor(ctx, query) })
      return
    }
    if (method === 'GET' && path === '/audit/export') {
      const query = parseAuditQuery(url)
      const format = url.searchParams.get('format') === 'jsonl' ? 'jsonl' : 'json'
      const entries = collectAuditEntries(memory, query)
      const body = format === 'jsonl'
        ? entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length > 0 ? '\n' : '')
        : JSON.stringify({
            schemaVersion: 2,
            exportedAt: Date.now(),
            query: publicAuditQuery(query),
            count: entries.length,
            entries,
          }, null, 2) + '\n'
      try {
        res.writeHead(200, {
          'content-type': format === 'jsonl' ? 'application/x-ndjson; charset=utf-8' : 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="dsh-memory-audit.${format === 'jsonl' ? 'jsonl' : 'json'}"`,
          'cache-control': 'no-store',
        })
        res.end(body)
      } catch { /* client disconnected */ }
      return
    }
    if (!memory?.store) throw new ApiError(503, 'MEMORY_UNAVAILABLE', 'memory provider 未加载')
    const store = memory.store
    // Scopes are created lazily, so a fresh process only knows the ones it has
    // touched. A management view must see everything written on disk (project
    // memories from earlier sessions included) — best-effort discovery, cached.
    discoverScopes(memory, store)

    // 会话级「记忆可见范围」:输入框旁的按钮读写这一对接口。
    if (method === 'GET' && path === '/visibility') {
      if (typeof memory.sessionVisibility !== 'function') {
        throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供会话可见范围接口（请升级 @restregular/dsh-memory）')
      }
      const sessionId = (url.searchParams.get('session') ?? '').trim()
      if (sessionId === '') throw new ApiError(400, 'SESSION_REQUIRED', 'session 参数不能为空')
      writeJson(res, { ok: true, value: visibilityPayload(ctx, memory, sessionId) })
      return
    }
    if (method === 'POST' && path === '/visibility') {
      if (typeof memory.setSessionVisibility !== 'function') {
        throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供会话可见范围接口（请升级 @restregular/dsh-memory）')
      }
      const body = await readJsonBody(req)
      const sessionId = typeof body?.session === 'string' ? body.session.trim() : ''
      if (sessionId === '') throw new ApiError(400, 'SESSION_REQUIRED', 'session 不能为空')
      let next = null
      const rawConfig = body?.visibility
      // 新协议:{ visibility: { scopes: [{ scope, read?, write? }], level } } | null
      // 兼容 0.19.0 的 { scopes: [{ scope, kinds? }] } 与 0.18 的 { scopes: string[] }:
      // 0.19.1 起不再限制记忆类型,提交里的 kinds 一律忽略。
      const rawScopes = rawConfig !== null && rawConfig !== undefined && typeof rawConfig === 'object'
        ? rawConfig.scopes
        : body?.scopes
      if (rawScopes !== null && rawScopes !== undefined) {
        if (!Array.isArray(rawScopes)) throw new ApiError(400, 'SCOPE_INVALID', 'scopes 必须是数组或 null')
        if (rawScopes.length === 0) throw new ApiError(400, 'SCOPE_EMPTY', '至少选择一个可见范围')
        const scopes = []
        for (const raw of rawScopes) {
          const scopeRaw = typeof raw === 'string' ? raw : raw?.scope
          if (typeof scopeRaw !== 'string' || scopeRaw.trim() === '') {
            throw new ApiError(400, 'SCOPE_INVALID', 'scope 必须是非空字符串')
          }
          const normalized = normalizeScopeInput(scopeRaw)
          if (!normalized.ok) throw new ApiError(400, normalized.code, normalized.message)
          if (normalized.kind === 'all' || normalized.kind === 'current-project' || normalized.kind === 'current-session') {
            throw new ApiError(400, 'SCOPE_INVALID', `可见范围必须是具体作用域键: ${JSON.stringify(scopeRaw)}`)
          }
          if (normalized.scope === undefined || scopes.some((item) => item.scope === normalized.scope)) continue
          // 0.23.0:read / write 状态。省略 = 可读可写;只有显式 false 才落盘。
          const read = typeof raw === 'object' && raw !== null && raw.read === false
          const write = typeof raw === 'object' && raw !== null && raw.write === false
          scopes.push({
            scope: normalized.scope,
            ...(read ? { read: false } : {}),
            ...(write ? { write: false } : {}),
          })
        }
        const levelRaw = rawConfig !== null && rawConfig !== undefined && typeof rawConfig === 'object' ? rawConfig.level : 'absolute'
        const level = levelRaw === 'normal' || levelRaw === 'none' ? levelRaw : 'absolute'
        next = { scopes, level }
      }
      // 工作区级绑定:省略 = 不改;数组 = 整体替换。与可见范围同一个保存动作提交。
      const rawBindings = body?.bindings
      if (rawBindings !== undefined) {
        if (typeof memory.setWorkspaceBindings !== 'function') {
          throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供工作区绑定接口（请升级 @restregular/dsh-memory）')
        }
        const bindings = normalizeBindings(rawBindings)
        let session
        try { session = ctx.get('sessions')?.get?.(sessionId) } catch { session = undefined }
        memory.setWorkspaceBindings({ session: session !== undefined ? session : { id: sessionId } }, bindings)
      }
      memory.setSessionVisibility(sessionId, next)
      writeJson(res, { ok: true, value: visibilityPayload(ctx, memory, sessionId) })
      return
    }

    // 记忆权限浮窗的「绑定」按钮**单独保存**（0.25.13）:绑定是工作区级设置
    // (本工作区新会话的默认可见范围),和「勾选范围 / 可读可写」的草稿无关,
    // 所以点一下立即落盘,不需要用户再点「保存」;也不注入上下文提示。
    if (method === 'POST' && path === '/bindings') {
      if (typeof memory.setWorkspaceBindings !== 'function') {
        throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供工作区绑定接口（请升级 @restregular/dsh-memory）')
      }
      const body = await readJsonBody(req)
      const sessionId = typeof body?.session === 'string' ? body.session.trim() : ''
      if (sessionId === '') throw new ApiError(400, 'SESSION_REQUIRED', 'session 不能为空')
      const bindings = normalizeBindings(body?.bindings)
      let session
      try { session = ctx.get('sessions')?.get?.(sessionId) } catch { session = undefined }
      const written = memory.setWorkspaceBindings({ session: session !== undefined ? session : { id: sessionId } }, bindings)
      writeJson(res, {
        ok: true,
        value: { sessionId, bindings: Array.isArray(written) ? written : bindings },
      })
      return
    }

    // 普通限制下的范围外访问审批:客户端浮层轮询待审批,用户点「拒绝 / 允许一次」后回写。
    // `summary=1` 是 0.25.14 新增的轻量口径:侧边栏阻塞提醒只需要 id + sessionId,
    // 不带条目正文,避免全局 1.5s 轮询把审批内容一遍遍传一遍。
    if (method === 'GET' && path === '/approvals') {
      if (typeof memory.pendingVisibilityApprovals !== 'function') {
        throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供可见域审批接口（请升级 @restregular/dsh-memory）')
      }
      const sessionId = (url.searchParams.get('session') ?? '').trim()
      const summary = url.searchParams.get('summary') === '1'
      const approvals = summary && typeof memory.pendingVisibilityApprovalPresence === 'function'
        ? memory.pendingVisibilityApprovalPresence(sessionId === '' ? undefined : sessionId)
        : memory.pendingVisibilityApprovals(sessionId === '' ? undefined : sessionId)
      writeJson(res, { ok: true, value: { approvals } })
      return
    }
    if (method === 'POST' && path === '/approvals') {
      if (typeof memory.answerVisibilityApproval !== 'function') {
        throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供可见域审批接口（请升级 @restregular/dsh-memory）')
      }
      const body = await readJsonBody(req)
      const id = typeof body?.id === 'string' ? body.id.trim() : ''
      if (id === '') throw new ApiError(400, 'APPROVAL_ID_REQUIRED', 'id 不能为空')
      const outcome = body?.outcome === 'allowed-once' ? 'allowed-once' : body?.outcome === 'rejected' ? 'rejected' : ''
      if (outcome === '') throw new ApiError(400, 'APPROVAL_OUTCOME_INVALID', 'outcome 必须是 allowed-once 或 rejected')
      // 0.21.0:逐条允许。省略 = 全部允许;空数组 = 一条都不允许(按拒绝处理)。
      const rawIds = body?.allowedIds
      if (rawIds !== undefined && rawIds !== null && !Array.isArray(rawIds)) {
        throw new ApiError(400, 'APPROVAL_IDS_INVALID', 'allowedIds 必须是字符串数组')
      }
      const allowedIds = Array.isArray(rawIds) ? rawIds.filter((value) => typeof value === 'string' && value !== '') : undefined
      // 0.50.0：拒绝时可附带用户填写的原因（可选，空串/非字符串一律忽略）。
      const reason = outcome === 'rejected' && typeof body?.reason === 'string' ? body.reason : undefined
      const answered = allowedIds === undefined
        ? memory.answerVisibilityApproval(id, outcome, undefined, reason)
        : memory.answerVisibilityApproval(id, outcome, allowedIds, reason)
      writeJson(res, { ok: true, value: { answered } })
      return
    }

    // 面板「记忆权限」：Agent 申请到的会话授权 + 撤销（0.25.0）。
    if (method === 'GET' && path === '/grants') {
      if (typeof memory.sessionGrants !== 'function') {
        throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供会话授权接口（请升级 @restregular/dsh-memory）')
      }
      const sessionId = (url.searchParams.get('session') ?? '').trim()
      if (sessionId === '') throw new ApiError(400, 'SESSION_REQUIRED', 'session 参数不能为空')
      writeJson(res, { ok: true, value: grantsPayload(ctx, memory, sessionId) })
      return
    }
    if (method === 'POST' && path === '/grants') {
      if (typeof memory.revokeGrant !== 'function') {
        throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供授权撤销接口（请升级 @restregular/dsh-memory）')
      }
      const body = await readJsonBody(req)
      const sessionId = typeof body?.session === 'string' ? body.session.trim() : ''
      const id = typeof body?.id === 'string' ? body.id.trim() : ''
      if (sessionId === '') throw new ApiError(400, 'SESSION_REQUIRED', 'session 不能为空')
      if (id === '') throw new ApiError(400, 'GRANT_ID_REQUIRED', 'id 不能为空')
      const revoked = memory.revokeGrant(sessionId, id)
      if (!revoked) throw new ApiError(404, 'GRANT_NOT_FOUND', '没有找到这条授权（可能已撤销或已过期）')
      const view = typeof body?.view === 'string' && body.view.trim() !== '' ? body.view.trim() : sessionId
      writeJson(res, { ok: true, value: grantsPayload(ctx, memory, view) })
      return
    }

    if (method === 'GET' && path === '/status') {
      const stats = typeof memory.scopeStats === 'function'
        ? memory.scopeStats()
        : store.allScopes().map((s) => ({ scope: s.scope, records: s.records.size, pendingEmbeds: s.embedPending.size }))
      // 作用域用途(0.28.0)：面板「记录 → 作用域」子标签页要展示的「这个域是干什么的」。
      // 与 memory_scopes 目录 / memory_search 的范围外清单同源(scope-meta 手写优先，
      // 没写过按类型给默认描述)，所以三处看到的用途永远一致。
      const catalog = new Map()
      try {
        if (typeof memory.scopeCatalog === 'function') {
          for (const entry of memory.scopeCatalog(undefined) ?? []) {
            if (entry && typeof entry.scope === 'string') catalog.set(entry.scope, entry)
          }
        }
      } catch { /* 目录是增强：拿不到就只有名称与条数 */ }
      // 会话标题是尽力而为的增强,而且要读会话事件日志:只给最近活跃的前 N 个查,
      // 其余直接用「会话 <id 前 16 位>」。列表本身**始终**完整(不受这个上限影响)。
      // 手写用途与默认描述的区分(0.29.0)：面板要能编辑「用途」，就得知道现在显示的是
      // 自己写的那句，还是按类型补的默认描述 —— 编辑框只预填手写的，否则一保存就把
      // 默认文案固化成手写内容。`descriptionSource` 就是给这个用的。
      const customDescriptionOf = (scope) => {
        try {
          const meta = typeof memory.scopeMeta === 'function' ? memory.scopeMeta(scope) : undefined
          return typeof meta?.description === 'string' ? meta.description.trim() : ''
        } catch {
          return ''
        }
      }
      const scopes = stats.map((s, index) => {
        const entry = catalog.get(s.scope)
        const custom = customDescriptionOf(s.scope)
        return {
          ...s,
          // 别名(项目 / 自定义作用域)也要带类型前缀;没有别名时退回按类型算的展示名。
          label: typeof s.name === 'string' && s.name !== ''
            ? scopeDisplayName(s.scope, s.name)
            : (index < TITLE_LOOKUP_LIMIT ? scopeLabel(ctx, s.scope) : fallbackScopeLabel(s.scope)),
          ...(custom !== ''
            ? { description: custom, descriptionSource: 'custom' }
            : entry !== undefined && typeof entry.description === 'string' && entry.description.trim() !== ''
              ? { description: entry.description.trim(), descriptionSource: 'default' }
              : {}),
          ...(entry !== undefined && typeof entry.origin === 'string' ? { origin: entry.origin } : {}),
          // 0.33.0：归档照实传（面板默认折叠，但仍可展开并解除）。
          //
          // 屏蔽**不传**：主面板没有 agent，`scopeCatalog(undefined)` 只反映兜底项目键
          // 那一层，会话级屏蔽在这里根本看不见，传上去只会是一份"半真"的状态。
          // 屏蔽的展示与解除都在会话面板的「记录」页（/session-records 带真实会话 id）。
          ...(entry !== undefined && entry.archived === true ? { archived: true } : {}),
          ...(entry !== undefined && typeof entry.archivedKind === 'string' ? { archivedKind: entry.archivedKind } : {}),
        }
      })
      // 删光记录不等于作用域消失：目录里有用途、却没有记录的作用域也列出来。
      // 只收**有元数据**的（updatedAt 来自 scope-meta）：默认三路里的 global / 当前项目
      // 也会出现在目录里，但它们未必真的落过盘，全塞进列表就是凭空多出两个作用域。
      // 别的会话的 session scope 不列 —— 它们的用途是空的，只会把清单变长。
      const seen = new Set(scopes.map((s) => s.scope))
      for (const [key, entry] of catalog) {
        if (seen.has(key) || key.startsWith('session:')) continue
        if (typeof entry.description !== 'string' || entry.description.trim() === '') continue
        if (!(typeof entry.updatedAt === 'number' && entry.updatedAt > 0)) continue
        scopes.push({
          scope: key,
          records: 0,
          pendingEmbeds: 0,
          updatedAt: entry.updatedAt,
          ...(typeof entry.name === 'string' && entry.name !== '' ? { name: entry.name } : {}),
          label: typeof entry.name === 'string' && entry.name !== ''
            ? scopeDisplayName(key, entry.name)
            : fallbackScopeLabel(key),
          description: entry.description.trim(),
          descriptionSource: customDescriptionOf(key) !== '' ? 'custom' : 'default',
          ...(typeof entry.origin === 'string' ? { origin: entry.origin } : {}),
          ...(entry.archived === true ? { archived: true } : {}),
          ...(typeof entry.archivedKind === 'string' ? { archivedKind: entry.archivedKind } : {}),
        })
      }
      let embedServer = null
      // older providers have no lifecycle API — the panel simply omits the card
      try { embedServer = (await memory.embedServerStatus?.()) ?? null } catch { embedServer = null }
      let rules = null
      try { rules = typeof memory.ruleStats === 'function' ? memory.ruleStats() : null } catch { rules = null }
      writeJson(res, { ok: true, value: { scopes, embedServer, rules } })
      return
    }
    // 0.42.0：更新卡片的数据源。CHANGELOG 随版本发布、进程内不会变，读一次缓存住；
    // 读不到(旧包没带/权限)就给空,releases 为空时客户端隐藏卡片,不影响面板其余部分。
    // 0.58.0：默认只回列表口径(version / title / items)；`?full=1` 才带每个版本的
    // 整段原文 body，供「点版本标题看完整更新内容」的弹窗用。
    if (method === 'GET' && path === '/changelog') {
      const changelog = readChangelog()
      writeJson(res, {
        ok: true,
        value: url.searchParams.get('full') === '1' ? changelog : changelogIndex(changelog),
      })
      return
    }
    // 归档 / 屏蔽的列表与解除（0.32.0）。面板「记录」页默认把这两类折叠起来，
    // 但用户要能看见并手动恢复：归档是生命周期事实（会话 / 项目），屏蔽是 Agent
    // 主动降噪。两者都不是删除 —— 解除即刻复原，不碰任何记忆正文。
    if (method === 'GET' && path === '/archive') {
      const archived = typeof memory.archivedProjectScopes === 'function'
        ? memory.archivedProjectScopes()
        : []
      // 会话归档是宿主生命周期驱动的（archivedSessionScopes 是 provider 内部状态），
      // 面板从目录里读：目录已带 archived + archivedKind，这就是唯一权威来源。
      let sessionArchived = []
      if (typeof memory.scopeCatalog === 'function') {
        try {
          sessionArchived = (memory.scopeCatalog(undefined) ?? [])
            .filter((item) => item?.archived === true && item?.archivedKind === 'session')
            .map((item) => item.scope)
        } catch { sessionArchived = [] }
      }
      writeJson(res, {
        ok: true,
        value: {
          project: archived.map((entry) => ({
            scope: entry.scope,
            label: scopeDisplayName(entry.scope),
            archivedAt: entry.archivedAt,
            createdBy: entry.createdBy,
            ...(typeof entry.note === 'string' && entry.note !== '' ? { note: entry.note } : {}),
            ...(entry.dormant === true ? { dormant: true } : {}),
          })),
          session: sessionArchived,
        },
      })
      return
    }
    if (method === 'POST' && path === '/archive') {
      const body = await readJsonBody(req)
      const scope = typeof body?.scope === 'string' ? body.scope.trim() : ''
      if (scope === '') throw new ApiError(400, 'SCOPE_INVALID', 'scope 不能为空')
      const restore = body?.restore === true
      if (restore) {
        if (typeof memory.restoreScope !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供归档解除接口（请升级 @restregular/dsh-memory）')
        writeJson(res, { ok: true, value: { scope, restored: memory.restoreScope(scope) } })
        return
      }
      if (typeof memory.archiveScope !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供归档接口（请升级 @restregular/dsh-memory）')
      const entry = memory.archiveScope(scope, 'user', typeof body?.note === 'string' ? body.note : undefined)
      writeJson(res, { ok: true, value: { scope, entry } })
      return
    }
    if (method === 'GET' && path === '/blocks') {
      if (typeof memory.listBlocks !== 'function') {
        throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供屏蔽接口（请升级 @restregular/dsh-memory）')
      }
      // 面板不带 agent：会话级 / 工作区级分别按 session / workspace 参数查，
      // 这样用户能看见「哪一层把这条藏起来了」，而不是只能看见合并后的结果。
      const sessionId = (url.searchParams.get('session') ?? '').trim()
      const workspace = (url.searchParams.get('workspace') ?? '').trim()
      const value = {
        session: sessionId !== '' && typeof memory.sessionBlocks === 'function' ? memory.sessionBlocks(sessionId) : [],
        workspace: workspace !== '' && typeof memory.workspaceBlocks === 'function' ? memory.workspaceBlocks(workspace) : [],
      }
      writeJson(res, { ok: true, value })
      return
    }
    if (method === 'POST' && path === '/blocks') {
      const body = await readJsonBody(req)
      const level = body?.level === 'workspace' ? 'workspace' : 'session'
      const sessionId = typeof body?.session === 'string' ? body.session.trim() : ''
      const workspace = typeof body?.workspace === 'string' ? body.workspace.trim() : ''
      const target = level === 'session' ? sessionId : workspace
      if (target === '') {
        throw new ApiError(400, 'SESSION_REQUIRED', level === 'session' ? 'session 不能为空' : 'workspace 不能为空')
      }
      if (body?.restore === true) {
        if (typeof memory.unblock !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供解除屏蔽接口（请升级 @restregular/dsh-memory）')
        // 面板解除时直接用存储层：按 id / scope 精确匹配，key 明确指定是哪一层。
        const match = {
          level,
          key: target,
          ...(typeof body?.id === 'string' && body.id !== '' ? { id: body.id } : {}),
          ...(typeof body?.scope === 'string' && body.scope !== '' ? { scope: body.scope } : {}),
          ...(typeof body?.recordId === 'string' && body.recordId !== '' ? { recordId: body.recordId } : {}),
        }
        const removed = memory.unblock(undefined, match)
        writeJson(res, { ok: true, value: { removed } })
        return
      }
      if (typeof memory.requestBlock !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供屏蔽接口（请升级 @restregular/dsh-memory）')
      // 面板是用户本人操作：审批在 UI 里已经点过一次，这里带一个已允许的审批答复。
      const original = memory.requestOutOfScope
      memory.requestOutOfScope = async () => ({ outcome: 'allowed-once' })
      // workspace 参数是**作用域键**（project:<路径>）；provider 从会话 cwd 反推项目键，
      // 所以这里必须脱掉 project: 前缀，否则会拼成 project:<cwd>/project:<路径>。
      const workspacePath = workspace.startsWith('project:') ? workspace.slice('project:'.length) : workspace
      let result
      try {
        result = await memory.requestBlock(
          level === 'session'
            ? { session: { header: { id: sessionId } } }
            : { session: { header: { id: sessionId, cwd: workspacePath } } },
          {
            ...(typeof body?.scope === 'string' && body.scope !== '' ? { scope: body.scope } : {}),
            ...(typeof body?.id === 'string' && body.id !== '' ? { id: body.id } : {}),
            level,
            tool: 'panel',
            description: typeof body?.reason === 'string' ? body.reason : undefined,
          },
        )
      } finally {
        memory.requestOutOfScope = original
      }
      writeJson(res, { ok: true, value: result })
      return
    }
    // 会话面板的「记录」页（0.33.0）：只列**这个会话权限范围内**的记忆。
    //
    // 与主面板的 /records 的关键区别是这里带着真实会话 id：能按 agent 口径解析
    // 默认读取范围（会话 + 项目 + global + 工作区绑定），也拿得到该会话**生效**的
    // 屏蔽（会话链含父会话 + 工作区级）。主面板没有 agent，按层级折叠屏蔽是做不
    // 准的（会话级屏蔽根本不会出现在它的视角里），所以屏蔽感知只放在这里。
    if (method === 'GET' && path === '/session-records') {
      const sessionId = (url.searchParams.get('session') ?? '').trim()
      if (sessionId === '') throw new ApiError(400, 'SESSION_REQUIRED', 'session 参数不能为空')
      const includeBlocked = url.searchParams.get('blocked') === '1'
      const query = url.searchParams.get('q') ?? ''
      // 宿主里能查到会话对象就用它（cwd / parentSession 都在上面），查不到退化成
      // 只有 id 的最小形状 —— resolveReadScopes 会按 id 解析出 session: 作用域。
      let session
      try { session = ctx.get('sessions')?.get?.(sessionId) } catch { session = undefined }
      const agentLike = { session: session !== undefined ? session : { id: sessionId } }
      // 这个会话实际能读的作用域集合 = 它的权限范围。显式「记忆范围」优先，否则是
      // 默认三路 + 工作区绑定。
      let scopes = []
      try {
        const resolved = typeof memory.resolveReadScopes === 'function' ? memory.resolveReadScopes(agentLike) : []
        if (Array.isArray(resolved)) scopes = resolved.filter((scope) => typeof scope === 'string' && scope !== '')
      } catch { scopes = [] }
      const catalog = new Map()
      try {
        if (typeof memory.scopeCatalog === 'function') {
          for (const entry of memory.scopeCatalog(agentLike) ?? []) {
            if (entry && typeof entry.scope === 'string') catalog.set(entry.scope, entry)
          }
        }
      } catch { /* 目录是增强：拿不到就只有名称与条数 */ }
      // 归档的作用域不再参与检索与注入，这里也不列：会话作用域随会话归档、项目
      // 作用域随工作区移除，都属于「生命周期已经结束」。
      const archived = new Set()
      for (const [key, entry] of catalog) if (entry.archived === true) archived.add(key)
      const liveScopes = scopes.filter((scope) => !archived.has(scope))
      // 该会话生效的屏蔽：工作区级更「重」，同一目标以工作区级为准；记录级按 id / 前缀。
      // 每条都留着屏蔽自己的 id —— 解除时按 id 精确删那一条，不会顺手带走别的。
      const blockedScopes = new Map()
      const blockedRecords = new Map()
      const blockedPrefixes = []
      try {
        const blocks = typeof memory.listBlocks === 'function' ? memory.listBlocks(agentLike) : []
        for (const block of Array.isArray(blocks) ? blocks : []) {
          if (!block) continue
          const level = block.level === 'workspace' ? 'workspace' : 'session'
          const hit = { id: typeof block.id === 'string' ? block.id : undefined, level }
          if (typeof block.scope === 'string' && block.scope !== '') {
            if (level === 'workspace' || !blockedScopes.has(block.scope)) blockedScopes.set(block.scope, hit)
          } else if (typeof block.recordId === 'string' && block.recordId !== '') {
            blockedRecords.set(block.recordId, hit)
          } else if (typeof block.prefix === 'string' && block.prefix !== '') {
            blockedPrefixes.push({ prefix: block.prefix, ...hit })
          }
        }
      } catch { /* 屏蔽是增强：拿不到就当作没有屏蔽 */ }
      const blockOf = (record) => {
        const scopeHit = blockedScopes.get(record.scope)
        if (scopeHit !== undefined) return scopeHit
        const recordHit = blockedRecords.get(record.id)
        if (recordHit !== undefined) return recordHit
        for (const { prefix, ...hit } of blockedPrefixes) {
          if (record.id.startsWith(prefix)) return hit
        }
        return undefined
      }
      const rows = []
      let records = []
      let blockedCount = 0
      // 全局反查一次(跨作用域修正 / 冲突):旧记录拿得到"被谁修正 / 被谁标冲突"。
      const correctedBy = buildCorrectedByMap(store)
      const contradictedBy = buildContradictedByMap(store)
      for (const scope of liveScopes) {
        const scopeStore = store.peek(scope) // 只读：不创建作用域文件
        const scopeHit = blockedScopes.get(scope)
        rows.push({
          scope,
          label: scopeLabel(ctx, scope),
          records: scopeStore !== undefined ? scopeStore.records.size : 0,
          ...(scopeHit !== undefined ? { blocked: true, blockedLevel: scopeHit.level } : {}),
        })
        if (scopeStore === undefined) continue
        for (const rec of collectScope(scopeStore, correctedBy, contradictedBy)) {
          const hit = blockOf(rec)
          if (hit !== undefined) {
            blockedCount += 1
            if (!includeBlocked) continue
            records.push({
              ...rec,
              blocked: true,
              blockedLevel: hit.level,
              ...(hit.id !== undefined ? { blockedId: hit.id } : {}),
            })
            continue
          }
          records.push(rec)
        }
      }
      if (query !== '') {
        const needle = query.trim().toLowerCase()
        records = records.filter((r) =>
          r.content.toLowerCase().includes(needle)
          || r.kind.toLowerCase().includes(needle)
          || r.tags.some((tag) => tag.toLowerCase().includes(needle)))
      }
      records.sort((a, b) => b.updatedAt - a.updatedAt)
      let workspace = null
      try {
        if (typeof memory.projectKeyFor === 'function') workspace = memory.projectKeyFor(agentLike)
      } catch { workspace = null }
      writeJson(res, {
        ok: true,
        value: {
          session: sessionId,
          workspace,
          scopes: rows,
          records,
          // 折叠开关要显示「有几个被藏起来了」，所以计数必须包含被折叠的那些。
          blockedCount,
        },
      })
      return
    }
    if (method === 'POST' && path === '/scope-meta') {
      // 用户编辑作用域的描述 / 别名（0.29.0）。面板是用户本人的操作，不带会话可见域；
      // 但只允许改**目录里看得见**的作用域,免得手滑把用途写到一条永远读不到的元数据上。
      if (typeof memory.describeScope !== 'function' && typeof memory.renameScope !== 'function') {
        throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供作用域编辑接口（请升级 @restregular/dsh-memory）')
      }
      const body = await readJsonBody(req)
      const scope = typeof body?.scope === 'string' ? body.scope.trim() : ''
      if (scope === '') throw new ApiError(400, 'SCOPE_INVALID', 'scope 不能为空')
      const wantDescription = typeof body?.description === 'string'
      const wantName = typeof body?.name === 'string'
      if (!wantDescription && !wantName) {
        throw new ApiError(400, 'SCOPE_NOTHING_TO_UPDATE', '至少提供 description（用途）或 name（别名）之一')
      }
      if (typeof memory.scopeCatalog === 'function') {
        let known = false
        try {
          known = (memory.scopeCatalog(undefined) ?? []).some((item) => item?.scope === scope)
        } catch { known = true /* 目录不可用时不拦：让 provider 自己校验 */ }
        if (!known) throw new ApiError(404, 'SCOPE_UNKNOWN', `目录里没有作用域 ${scope}（可能刚被删除或改名）`)
      }
      let description
      if (wantDescription) {
        if (typeof memory.describeScope !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供作用域用途编辑接口')
        description = memory.describeScope(scope, String(body.description), 'user').description
      }
      let name
      if (wantName) {
        if (typeof memory.renameScope !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供作用域别名编辑接口')
        name = memory.renameScope(scope, String(body.name)).name ?? ''
      }
      writeJson(res, {
        ok: true,
        value: {
          scope,
          ...(wantDescription ? { description } : {}),
          ...(wantName ? { name } : {}),
        },
      })
      return
    }
    if (method === 'GET' && path === '/settings') {
      if (typeof memory.injectSettings !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供注入设置接口（请升级 @restregular/dsh-memory）')
      writeJson(res, { ok: true, value: memory.injectSettings() })
      return
    }
    // 0.60.0：设置里的提示词默认存空串，「填入默认提示词」按钮要有一份权威文案。
    // 与注入路径共用同一份常量（inject-prompts.ts），不会出现"面板填的和实际注入的不一样"。
    if (method === 'GET' && path === '/settings/defaults') {
      writeJson(res, { ok: true, value: BUILTIN_PROMPTS })
      return
    }
    if (method === 'POST' && path === '/settings') {
      if (typeof memory.updateInjectSettings !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供注入设置接口（请升级 @restregular/dsh-memory）')
      const body = await readJsonBody(req)
      writeJson(res, { ok: true, value: memory.updateInjectSettings(body) })
      return
    }

    // 记忆钩子（0.35.0）：规则附带的代码。面板是**唯一**能看/改/批代码的地方 ——
    // 工具那边只能让模型提交代码，而代码会在 DSH 进程里执行，用户必须能逐行审查。
    if (method === 'GET' && path === '/hooks') {
      if (typeof memory.listHooks !== 'function') {
        throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供记忆钩子接口（请升级 @restregular/dsh-memory）')
      }
      const pending = typeof memory.hookPendingApproval === 'function'
      writeJson(res, {
        ok: true,
        value: {
          hooks: memory.listHooks().map((hook) => ({
            ...hook,
            pendingApproval: pending ? memory.hookPendingApproval(hook.id) : false,
          })),
          settings: typeof memory.hookSettings === 'function' ? memory.hookSettings() : undefined,
          // 0.40.0：逐次调用审计（内存环，最新在前）。面板据此展示"刚才那次改写了没有"。
          calls: typeof memory.hookCallLog === 'function' ? memory.hookCallLog({ limit: 100 }) : [],
        },
      })
      return
    }

    // 保存 / 审批 / 开关 / 删除 / 试跑：一个入口，按 body.action 分开。
    if (method === 'POST' && path === '/hooks') {
      const body = await readJsonBody(req)
      const action = typeof body?.action === 'string' ? body.action : 'save'
      const by = typeof body?.by === 'string' && body.by !== '' ? body.by : 'user'

      if (action === 'approve') {
        if (typeof memory.approveHook !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供记忆钩子审批接口')
        const id = typeof body.id === 'string' ? body.id : ''
        if (id === '') throw new ApiError(400, 'HOOK_ID_REQUIRED', 'id 不能为空')
        writeJson(res, { ok: true, value: { approved: memory.approveHook(id) } })
        return
      }

      if (action === 'revoke-approval') {
        // 0.38.0：撤销批准 ≠ 停用 —— 代码保留、变回待批准；未批准不会运行。
        if (typeof memory.revokeHookApproval !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供撤销批准接口（请升级 @restregular/dsh-memory）')
        const id = typeof body.id === 'string' ? body.id : ''
        if (id === '') throw new ApiError(400, 'HOOK_ID_REQUIRED', 'id 不能为空')
        writeJson(res, { ok: true, value: { revoked: memory.revokeHookApproval(id) } })
        return
      }

      if (action === 'delete') {
        if (typeof memory.deleteHook !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供记忆钩子接口')
        const id = typeof body.id === 'string' ? body.id : ''
        if (id === '') throw new ApiError(400, 'HOOK_ID_REQUIRED', 'id 不能为空')
        writeJson(res, { ok: true, value: { removed: memory.deleteHook(id) ? 1 : 0 } })
        return
      }

      if (action === 'run') {
        if (typeof memory.runHookTrial !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供记忆钩子试跑接口（请升级 @restregular/dsh-memory）')
        const id = typeof body.id === 'string' ? body.id : ''
        const content = typeof body.content === 'string' ? body.content : ''
        if (content.trim() === '') throw new ApiError(400, 'HOOK_CONTENT_REQUIRED', 'content 不能为空（试跑要一段样例正文）')
        const hook = typeof memory.getHook === 'function' ? memory.getHook(id) : undefined
        if (hook === undefined) throw new ApiError(404, 'HOOK_NOT_FOUND', '没有找到这个钩子')
        // 0.35.2：按 id 精确试跑、绕过审批门禁 —— 新脚本未批准时也要能先看判断结果。
        const outcomes = memory.runHookTrial(id, {
          memory: {
            scope: hook.scopes[0] ?? 'global',
            kind: hook.kinds[0] ?? 'rule',
            content,
            tags: [],
            importance: 0.8,
          },
          tool: 'panel',
        })
        writeJson(res, { ok: true, value: { outcomes } })
        return
      }

      if (action === 'reset-stats') {
        // 0.40.0：只清累计计数，不动代码与批准指纹 —— 调完已批准的脚本仍然会跑。
        if (typeof memory.resetHookStats !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供重置统计接口（请升级 @restregular/dsh-memory）')
        const id = typeof body.id === 'string' ? body.id : ''
        if (id === '') throw new ApiError(400, 'HOOK_ID_REQUIRED', 'id 不能为空')
        const cleared = memory.resetHookStats(id)
        if (cleared === null) throw new ApiError(404, 'HOOK_NOT_FOUND', '没有找到这个钩子')
        const fresh = typeof memory.getHook === 'function' ? memory.getHook(id) : undefined
        writeJson(res, { ok: true, value: { cleared, hook: fresh } })
        return
      }

      if (action === 'settings') {
        if (typeof memory.updateHookSettings !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供记忆钩子设置接口')
        writeJson(res, { ok: true, value: memory.updateHookSettings(body.settings ?? {}) })
        return
      }

      // 默认 = 保存（新建或更新）。面板里的代码是**用户本人**提交的，所以保存即记为
      // 已批准：否则用户改完还得再点一次批准，纯属添堵。模型提交的代码走的是另一条
      // 路径（memory_hooks / memory_save），那条必须经过审批。
      if (typeof memory.saveHook !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供记忆钩子接口')
      const code = typeof body.code === 'string' ? body.code : ''
      if (code.trim() === '') throw new ApiError(400, 'HOOK_CODE_REQUIRED', 'code 不能为空')
      const phase = body.phase === 'after-save' || body.phase === 'before-inject' || body.phase === 'before-save'
        ? body.phase
        : 'before-save'
      let saved
      try {
        saved = memory.saveHook({
          ...(typeof body.id === 'string' && body.id !== '' ? { id: body.id } : {}),
          ...(typeof body.name === 'string' && body.name.trim() !== '' ? { name: body.name } : {}),
          phase,
          code,
          ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          ...(Array.isArray(body.scopes) ? { scopes: body.scopes.map(String) } : {}),
          ...(Array.isArray(body.kinds) ? { kinds: body.kinds.map(String) } : {}),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
          ...(typeof body.ruleId === 'string' && body.ruleId !== '' ? { ruleId: body.ruleId } : {}),
          createdBy: by,
        })
      } catch (error) {
        throw new ApiError(400, 'HOOK_INVALID', error instanceof Error ? error.message : String(error))
      }
      if (typeof memory.approveHook === 'function') memory.approveHook(saved.id)
      console.log(`[dsh-memory-panel] 记忆钩子已保存 ${saved.id} (${saved.phase})`)
      writeJson(res, { ok: true, value: { hook: { ...saved, pendingApproval: false } } })
      return
    }
    if (method === 'POST' && path === '/create') {
      if (typeof memory.createRecord !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供新建接口（请升级 @restregular/dsh-memory）')
      const body = await readJsonBody(req)
      const record = await memory.createRecord({
        ...(typeof body.scope === 'string' ? { scope: body.scope } : {}),
        ...(typeof body.kind === 'string' ? { kind: body.kind } : {}),
        ...(typeof body.content === 'string' ? { content: body.content } : {}),
        ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
        ...(typeof body.importance === 'number' ? { importance: body.importance } : {}),
        ...(typeof body.ttlMs === 'number' ? { ttlMs: body.ttlMs } : {}),
        ...(typeof body.expiresAt === 'number' ? { expiresAt: body.expiresAt } : {}),
        ...(Array.isArray(body.triggers) ? { triggers: body.triggers.map(String) } : {}),
      })
      console.log(`[dsh-memory-panel] 新建 ${record.kind} @ ${record.scope}: ${record.id}`)
      writeJson(res, { ok: true, value: { record } })
      return
    }
    if (method === 'GET' && path === '/export') {
      if (typeof memory.exportAll !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供导出接口（请升级 @restregular/dsh-memory）')
      writeJson(res, { ok: true, value: memory.exportAll() })
      return
    }
    if (method === 'POST' && path === '/import') {
      if (typeof memory.importRecords !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供导入接口（请升级 @restregular/dsh-memory）')
      const body = await readJsonBody(req)
      const result = await memory.importRecords(body)
      console.log(`[dsh-memory-panel] 导入完成: 新增 ${result.imported} / 跳过 ${result.skipped} / 失败 ${result.rejected}`)
      writeJson(res, { ok: true, value: result })
      return
    }
    if (method === 'GET' && path === '/embed/status') {      if (typeof memory.embedServerStatus !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供向量服务管理接口')
      writeJson(res, { ok: true, value: await memory.embedServerStatus() })
      return
    }
    if (method === 'POST' && path === '/embed/start') {
      if (typeof memory.startEmbedServerManually !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供向量服务管理接口')
      const state = await memory.startEmbedServerManually()
      console.log(`[dsh-memory-panel] 手动启动向量服务 -> ${state}`)
      writeJson(res, { ok: true, value: { state, ...(await memory.embedServerStatus()) } })
      return
    }
    if (method === 'POST' && path === '/embed/stop') {
      if (typeof memory.stopEmbedServerManually !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供向量服务管理接口')
      const out = memory.stopEmbedServerManually()
      console.log(`[dsh-memory-panel] 手动停止向量服务 -> ${out.reason}`)
      writeJson(res, { ok: true, value: { ...out, ...(await memory.embedServerStatus()) } })
      return
    }
    if (method === 'GET' && path === '/embed/model') {
      if (typeof memory.modelsReport !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供模型清单接口（请升级 @restregular/dsh-memory）')
      writeJson(res, { ok: true, value: await memory.modelsReport(false) })
      return
    }
    if (method === 'POST' && path === '/embed/model/refresh') {
      if (typeof memory.modelsReport !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供模型清单接口（请升级 @restregular/dsh-memory）')
      // 强制重探硬件:用户点了「重新检测」,缓存必须让路。
      writeJson(res, { ok: true, value: await memory.modelsReport(true) })
      return
    }
    if (method === 'POST' && path === '/embed/install') {
      if (typeof memory.installVectorBackend !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供自动安装接口（请升级 @restregular/dsh-memory）')
      // 面板可以带选择:预设 / 档位 / 风味,或者一个完全自定义的 GGUF。
      const body = await readJsonBody(req)
      const override = {}
      if (typeof body.preset === 'string' && body.preset !== '') override.preset = body.preset
      if (typeof body.variant === 'string' && body.variant !== '') override.variant = body.variant
      if (typeof body.flavor === 'string' && body.flavor !== '') override.flavor = body.flavor
      if (body.custom !== undefined && typeof body.custom === 'object' && body.custom !== null) {
        const url = String(body.custom.url ?? '')
        const dims = Number(body.custom.dims)
        if (url === '' || !Number.isFinite(dims) || dims <= 0) throw new ApiError(400, 'CUSTOM_MODEL_INVALID', '自定义模型需要 url 与 dims')
        override.custom = {
          url,
          dims,
          ...(body.custom.file ? { file: String(body.custom.file) } : {}),
          ...(body.custom.pooling ? { pooling: String(body.custom.pooling) } : {}),
        }
      }
      memory.installVectorBackend(override)
      console.log(`[dsh-memory-panel] 开始下载向量服务 ${JSON.stringify(override)}`)
      writeJson(res, { ok: true, value: { ...(await memory.embedServerStatus()) } })
      return
    }
    if (method === 'POST' && path === '/embed/install/cancel') {
      if (typeof memory.cancelVectorInstall !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供自动安装接口（请升级 @restregular/dsh-memory）')
      memory.cancelVectorInstall()
      console.log('[dsh-memory-panel] 取消下载本地向量服务')
      writeJson(res, { ok: true, value: { ...(await memory.embedServerStatus()) } })
      return
    }
    if (method === 'POST' && path === '/embed/uninstall') {
      if (typeof memory.uninstallVectorBackend !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供卸载接口（请升级 @restregular/dsh-memory）')
      const out = memory.uninstallVectorBackend()
      console.log(`[dsh-memory-panel] 卸载向量服务 -> ${out.reason}，释放 ${(out.freedBytes / 1048576).toFixed(1)} MB`)
      writeJson(res, { ok: true, value: { ...out, ...(await memory.embedServerStatus()) } })
      return
    }
    if (method === 'POST' && path === '/embed/reindex') {
      if (typeof memory.reindexAll !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供向量重建接口（请升级 @restregular/dsh-memory）')
      // 同步部分只作废旧向量 + 排队,真正的重嵌在后台跑,不阻塞请求;进度看 /status 的待嵌入计数。
      const result = memory.reindexAll() ?? {}
      const total = typeof result.total === 'number' ? result.total : 0
      console.log(`[dsh-memory-panel] 开始重建全部向量:${total} 条`)
      writeJson(res, { ok: true, value: { scheduled: true, records: total } })
      return
    }
    if (method === 'POST' && path === '/data/wipe') {
      if (typeof memory.wipeAllRecords !== 'function') throw new ApiError(501, 'NOT_SUPPORTED', 'provider 未提供数据清理接口（请升级 @restregular/dsh-memory）')
      const body = await readJsonBody(req)
      // Deleting everything is irreversible: require the caller to say so out
      // loud, not just to click a button.
      if (String(body.confirm ?? '') !== 'delete') throw new ApiError(400, 'CONFIRM_REQUIRED', '需要 confirm: "delete" 才执行删除')
      const out = memory.wipeAllRecords()
      console.log(`[dsh-memory-panel] 清空记忆数据 -> ${out.removed} 条 / ${out.scopes.length} 个作用域`)
      writeJson(res, { ok: true, value: { ...out, ...(await memory.embedServerStatus()) } })
      return
    }
    if (method === 'GET' && path === '/records') {
      const rawScope = url.searchParams.get('scope')
      const query = (url.searchParams.get('q') ?? '').trim().toLowerCase()
      const idQuery = (url.searchParams.get('id') ?? '').trim()
      // 归档默认**不出现在列表里**（0.32.0）。这不是权限：用户点开开关就能看到，
      // 只是日常浏览不该被"已经归档的旧会话"填满。
      //
      // 屏蔽**不再折叠**（0.33.0）：屏蔽按会话 / 工作区生效，而主面板没有 agent
      // （`scopeCatalog(undefined)` 只能拿到兜底项目键那一层），在这里按屏蔽折叠
      // 既漏会话级屏蔽、又会把用户本想看的记录藏起来。屏蔽感知挪到了会话面板的
      // 「记录」页（/session-records，带着真实会话 id）。
      const includeArchived = url.searchParams.get('archived') === '1'
      // scope 先过同一套规范化:非法 → 400(而不是当成一个陌生 scope 去建文件);
      // 合法但不存在的 scope → 空列表。`peek`/`peekScope`,**绝不通过 store.scope() 创建**。
      const stores = selectedStores(store, resolveScopeSelection(memory, rawScope))
      // 目录一次拿全：归档状态与展示名同源，避免两次查询之间状态漂移。
      const catalog = new Map()
      try {
        if (typeof memory.scopeCatalog === 'function') {
          for (const entry of memory.scopeCatalog(undefined) ?? []) {
            if (entry && typeof entry.scope === 'string') catalog.set(entry.scope, entry)
          }
        }
      } catch { /* 目录拿不到就不过滤：宁可多显示，也不能凭空吞掉记录 */ }
      const hiddenScopes = new Set()
      // 用户**显式选了一个作用域**时不折叠：那一刻他就是要看这一份，藏起来等于点不动。
      const explicitScope = typeof rawScope === 'string' && rawScope.trim() !== ''
      if (catalog.size > 0 && !explicitScope) {
        for (const [key, entry] of catalog) {
          if (!includeArchived && entry.archived === true) hiddenScopes.add(key)
        }
      }
      let records = []
      // 全局反查一次(跨作用域修正 / 冲突):列表记录带反向关系。
      const correctedBy = buildCorrectedByMap(store)
      const contradictedBy = buildContradictedByMap(store)
      for (const s of stores) {
        if (hiddenScopes.has(s.scope)) continue
        records.push(...collectScope(s, correctedBy, contradictedBy))
      }
      if (query) {
        // 0.52.0：ID 搜索——q 长得像完整 UUID 或 8 位短 id 时按 id 前缀匹配，
        // 这样用户把工具/审计里的 id 直接粘进搜索框就能定位记录，不必切入口。
        const idLike = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$|^[0-9a-f]{8}$/i.test(query)
        const lowerQuery = query.toLowerCase()
        records = records.filter((r) =>
          (idLike && r.id.toLowerCase().startsWith(lowerQuery))
          || r.content.toLowerCase().includes(query)
          || r.kind.toLowerCase().includes(query)
          || r.tags.some((t) => t.toLowerCase().includes(query)))
      }
      if (idQuery) {
        records = records.filter((r) => r.id === idQuery || r.id.startsWith(idQuery))
      }
      writeJson(res, { ok: true, value: { records } })
      return
    }
    // 记录页的「语义检索」:和 memory_search 同一套召回排序(向量 + 词法 + 可选重排),
    // 由 provider 的 searchForPanel 执行 —— 只读、不写访问计数,并报告向量通道是否
    // 真的参与,面板据此如实标注「语义排序」还是「退回关键词」。
    if (method === 'GET' && path === '/search') {
      const text = (url.searchParams.get('q') ?? '').trim()
      if (text === '') throw new ApiError(400, 'QUERY_EMPTY', '搜索内容不能为空')
      let topK = 20
      const rawTopK = (url.searchParams.get('topK') ?? '').trim()
      if (rawTopK !== '') {
        if (!/^\d+$/.test(rawTopK)) throw new ApiError(400, 'QUERY_INVALID', 'topK 必须是 1..50 的整数')
        topK = Number(rawTopK)
        if (topK < 1 || topK > 50) throw new ApiError(400, 'QUERY_INVALID', 'topK 必须在 1..50 之间')
      }
      const scopes = selectedStores(store, resolveScopeSelection(memory, url.searchParams.get('scope')))
      const keys = scopes.map((s) => s.scope)
      // 空集合不能交给旧 provider 的 search():它会退回"默认项目 + global",
      // 等于点了一个不存在的 scope 却搜出别的 scope 的记录。
      if (keys.length === 0) {
        writeJson(res, { ok: true, value: { hits: [], mode: 'lexical', reason: 'no-records', embedded: 0, total: 0 } })
        return
      }
      const totalRecords = scopes.reduce((n, s) => n + s.records.size, 0)
      // 全局反查一次(跨作用域修正 / 冲突)。
      const correctedBy = buildCorrectedByMap(store)
      const contradictedBy = buildContradictedByMap(store)
      const wireHit = (hit) => {
        const scopeStore = store.peek(hit.record.scope)
        const record = wireRecord(
          hit.record,
          scopeStore ?? { embedPending: new Map(), vectors: new Map() },
          correctedBy.get(hit.record.id) ?? null,
          contradictedBy.get(hit.record.id) ?? null,
        )
        return typeof hit.score === 'number' ? { ...record, score: hit.score } : record
      }
      let result
      if (typeof memory.searchForPanel === 'function') {
        result = await memory.searchForPanel({ text, scopes: keys, topK })
      } else if (typeof memory.search === 'function') {
        // 旧 provider 没有面板专用入口:退回通用检索(会写访问计数),向量是否参与
        // 只能按"有没有向量"来推断。
        let embedded = 0
        for (const s of scopes) embedded += s.vectors.size
        const hits = await memory.search({ text, scopes: keys, topK })
        result = {
          hits,
          mode: embedded > 0 ? 'vector' : 'lexical',
          ...(embedded > 0 ? {} : { reason: 'no-vectors' }),
          embedded,
          total: totalRecords,
        }
      } else {
        // 连检索接口都没有:退回 /records?q= 同口径的关键词过滤,面板不至于空转。
        const lowercase = text.toLowerCase()
        const hits = []
        for (const s of scopes) {
          for (const r of collectScope(s, correctedBy, contradictedBy)) {
            if (r.content.toLowerCase().includes(lowercase)
              || r.kind.toLowerCase().includes(lowercase)
              || r.tags.some((t) => t.toLowerCase().includes(lowercase))) hits.push({ record: r })
          }
        }
        result = { hits: hits.slice(0, topK), mode: 'lexical', reason: 'provider-lexical', embedded: 0, total: totalRecords }
      }
      writeJson(res, {
        ok: true,
        value: {
          hits: result.hits.slice(0, topK).map(wireHit),
          mode: result.mode,
          ...(result.reason !== undefined ? { reason: result.reason } : {}),
          embedded: result.embedded ?? 0,
          total: result.total ?? totalRecords,
        },
      })
      return
    }
    if (method === 'POST' && path === '/update') {
      const body = await readJsonBody(req)
      const id = String(body.id ?? '')
      // 0.23.0:编辑 = 新建一条修正版,旧记录不原地修改。旧 provider 没有
      // reviseRecord 时才退回原来的原地编辑,避免版本错配直接报错。
      if (typeof memory.reviseRecord === 'function') {
        const input = { id }
        if (body.content !== undefined) input.content = String(body.content)
        if (body.kind !== undefined) input.kind = String(body.kind)
        if (body.importance !== undefined) input.importance = Number(body.importance)
        if (body.tags !== undefined) input.tags = Array.isArray(body.tags) ? body.tags.map(String) : []
        if (body.triggers !== undefined) input.triggers = Array.isArray(body.triggers) ? body.triggers.map(String) : []
        if (body.expiredAt === null) input.expiresAt = null
        else if (typeof body.expiresAt === 'number') input.expiresAt = body.expiresAt
        else if (typeof body.ttlMs === 'number' && body.ttlMs > 0) input.ttlMs = body.ttlMs
        const { record, superseded } = await memory.reviseRecord(input)
        const scopeStore = store.peek(record.scope) ?? { embedPending: new Map(), vectors: new Map() }
        // 全局反查一次(跨作用域修正):修正版本身若又被别的记录修正,也要如实标出。
        const supersededBy = buildCorrectedByMap(store).get(record.id) ?? null
        console.log(`[dsh-memory-panel] 修正记忆 ${superseded} -> ${record.id}`)
        writeJson(res, { ok: true, value: { record: wireRecord(record, scopeStore, supersededBy), superseded } })
        return
      }
      let target = null
      for (const s of store.allScopes()) {
        const rec = s.records.get(id)
        if (rec) { target = { s, rec }; break }
      }
      if (!target) throw new ApiError(404, 'RECORD_NOT_FOUND', `no record ${id}`)
      const { s, rec } = target
      let reindex = false
      if (body.content !== undefined) {
        const content = String(body.content)
        if (!content.trim()) throw new ApiError(400, 'CONTENT_EMPTY', 'content 不能为空')
        if (content !== rec.content) {
          rec.content = content
          // 旧向量作废:内存 + 磁盘一起丢掉(vectorsDirty),再排队重建。
          // 只删内存不标 dirty 的话,重启后 load 会看到旧向量、把它当成"已嵌入"。
          s.vectors.delete(id)
          s.vectorsDirty = true
          s.embedPending.add(id)
          reindex = true
        }
      }
      if (body.kind !== undefined) rec.kind = String(body.kind)
      if (body.importance !== undefined) rec.importance = Math.min(1, Math.max(0, Number(body.importance) || 0))
      if (body.tags !== undefined) rec.tags = Array.isArray(body.tags) ? body.tags.map(String) : []
      if (body.triggers !== undefined) rec.triggers = Array.isArray(body.triggers) ? body.triggers.map(String) : []
      if (body.supersededBy !== undefined) rec.supersedes = body.supersededBy === null ? undefined : String(body.supersededBy)
      // 过期时间:null 清除;expiresAt 绝对时间优先;ttlMs 相对当前时间。
      if (body.expiredAt === null) delete rec.expiredAt
      else if (typeof body.expiresAt === 'number') rec.expiredAt = body.expiresAt
      else if (typeof body.ttlMs === 'number' && body.ttlMs > 0) rec.expiredAt = Date.now() + body.ttlMs
      rec.updatedAt = Date.now()
      // 改动本身要进增量(flush 只落增量,不再整份快照覆盖);向量作废靠 vectorsDirty。
      s.insert(rec)
      store.scheduleFlush()
      // 立即重建向量(不等 60s 的定时回填);失败就留在 pending 里由重试兜底。
      if (reindex && typeof memory.reindexRecord === 'function') {
        void memory.reindexRecord(rec.scope, id).catch(() => {})
      }
      writeJson(res, { ok: true, value: { record: wireRecord(rec, s) } })
      return
    }
    if (method === 'POST' && path === '/delete') {
      const body = await readJsonBody(req)
      let removed = false
      for (const s of store.allScopes()) {
        if (s.records.has(String(body.id))) { removed = s.remove(String(body.id)); break }
      }
      if (!removed) throw new ApiError(404, 'RECORD_NOT_FOUND', `no record ${body.id}`)
      store.scheduleFlush()
      writeJson(res, { ok: true, value: { removed: 1 } })
      return
    }
    throw new ApiError(404, 'not_found', `unknown endpoint ${method} ${path}`)
  } catch (error) {
    ctx?.logger?.warn?.(error instanceof Error ? error : new Error(String(error)))
    writeError(res, error)
  }
}

export const name = 'dsh-memory-panel'
/** 路由处理器(导出供测试直接调用:围栏、规范化、peek 行为都在这里)。 */
export { handle as handleRequest }
export function apply(ctx, config = {}) {
  const routePath = String(config.route || '/memory/api').replace(/\/$/, '')
  try {
    // 动态注入(cordis ctx.inject):webServer 已就绪则立即回调,否则等它出现,
    // 不阻塞 entry 激活,也绝不让缺服务变成 fiber FAILED(dsh-client-modules 同款)。
    ctx.inject(['webServer'], (svcCtx) => {
      try {
        const webServer = svcCtx.get('webServer')
        if (!webServer || typeof webServer.register !== 'function') {
          console.log('[dsh-memory-panel] webServer 不可用,面板 API 不注册(记忆工具不受影响)')
          return
        }
        webServer.register({
          kind: 'prefix',
          path: routePath,
          // returning the promise is ignored by the http server but makes the
          // handler awaitable in tests/host-sim
          handler: (req, res) => Promise.resolve(handle(ctx, routePath, req, res))
            .catch((error) => writeError(res, error)),
        })
        console.log(`[dsh-memory-panel] 路由已注册 ${routePath}`)
      } catch (error) {
        console.log('[dsh-memory-panel] 路由注册失败(可能已存在,复用):', error?.message)
      }
    })
  } catch (error) {
    // 铁律:面板绝不允许把异常抛回 cordis(desktop fail-loud 会拖垮整个启动)
    console.error('[dsh-memory-panel] apply 意外失败(已吞掉,不影响启动):', error?.message)
  }
}


//# sourceURL=source/memory-panel/lib/index.js