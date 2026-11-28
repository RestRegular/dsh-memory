/**
 * Cordis wiring for dsh-memory-local. Loaded only inside DSH.
 *
 * Per the official docs:
 *  - registers the service so consumers reach it as `ctx.memory`
 *  - the LLM rerank caller adapts `ctx.llm` (one-shot GenerateOptions with
 *    RequestUserInput) — attached lazily via ctx.get, so the plugin never sits
 *    PENDING just because no LLM adapter is loaded
 */
import { Service,              } from '@deepseek-ai/cordis'
             
            
                  
              
               
                  
              
                   
import { LocalMemoryService,                        } from './index.js'
                                             

export const name = 'dsh-memory-local'

export class CordisMemoryService extends Service {
          impl                    

  constructor(ctx         , config                    = {}) {
    super(ctx, 'memory')
    this.impl = new LocalMemoryService(config)
    // 会话可见范围的继承要沿 parentSession 链走;这里只放一个惰性查询,
    // sessions 服务晚于本插件就绪也能在真正解析时拿到。
    this.impl.setSessionLookup((id) => {
      try {
        return (ctx.get('sessions')                                                    )?.get?.(id)
      } catch {
        return undefined
      }
    })
    // 0.30.0：会话作用域跟随宿主会话生命周期。归档状态**实时**读取
    // `workspaceRegistry.archivedSessionIds`，不缓存、不复制 —— 归档即刻不可检索，
    // 恢复即刻复原，不需要任何同步动作。
    this.impl.setArchivedSessionLookup(() => {
      try {
        const registry = ctx.get('workspaceRegistry')                                                
        const ids = registry?.archivedSessionIds
        return Array.isArray(ids) ? ids.filter((id)               => typeof id === 'string') : []
      } catch {
        return []
      }
    })
    this.attachSessionLifecycle(ctx)
    // 0.32.0：项目作用域归档绑定工作区 —— 工作区从侧边栏删除时归档转 dormant
    // （记忆仍保留、仍不参与检索），重新加入时自动解除归档。宿主没有可靠的
    // workspace 删除事件（`workspace/delete` 是 UI 层 emit），所以按需对账：
    // 装配期一次 + 每次目录/统计查询前一次（带节流，见 LocalMemoryService）。
    this.impl.setWorkspaceExistsLookup((scope) => {
      try {
        const registry = ctx.get('workspaceRegistry')     
                                                        
                                                   
                     
        if (registry === undefined) return undefined
        const path = scope.startsWith('project:') ? scope.slice('project:'.length) : ''
        if (path === '') return undefined
        if (typeof registry.resolveByPath === 'function') {
          return registry.resolveByPath(path) !== undefined
        }
        const list = registry.list?.()
        if (!Array.isArray(list)) return undefined
        const wanted = path.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
        return list.some((item) => {
          const itemPath = typeof item?.path === 'string' ? item.path : ''
          return itemPath.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase() === wanted
        })
      } catch {
        return undefined
      }
    })
    try {
      this.impl.reconcileArchivedScopesNow()
    } catch {
      // 对账失败不影响加载：归档状态保持原样，下次查询再试。
    }
    // 0.11.1:同一个目录因为 `D:/x` 与 `D:\x` 写法不同而分叉成两个 scope 的历史数据,
    // 在装配期合并一次(每进程一次;失败只影响合并,不影响读写)。
    try {
      this.impl.reconcileScopes()
    } catch {
      // 合并失败:两个 scope 继续并存(读写仍然正常),不阻断插件加载
    }
    ctx.effect(() => () => this.impl.flushSync())
    this.attachRerank(ctx, config)
  }

  /**
   * 0.30.0：把「会话作用域」接到宿主的会话生命周期上。
   *
   * - **创建**：`session/created` 时系统自动建立会话作用域（只写用途元数据，不写记忆）；
   * - **归档 / 恢复**：不写任何东西 —— 检索与授权实时读
   *   `workspaceRegistry.archivedSessionIds`，归档即不可检索，恢复即复原；
   * - 启动补建：`sessions` 服务就绪后，给已存在的会话补上作用域。
   *
   * 监听器绝不能抛：`session/created` 的异常会回滚会话创建（宿主契约）。
   */
          attachSessionLifecycle(ctx         )       {
    try {
      ctx.on('session/created', (session         ) => {
        try {
          const id = liveSessionIdOf(session)
          if (id !== undefined) this.impl.ensureSessionScope(id)
        } catch {
          // 记忆侧失败不能回滚会话创建。
        }
      })
    } catch {
      // 老宿主没有该事件：退化为懒创建（第一次写记忆时才建作用域）。
    }
    try {
      ctx.inject(['sessions'], (child) => {
        try {
          const sessions = child.get('sessions')                                    
          const list = sessions?.list?.()
          if (!Array.isArray(list)) return
          for (const session of list) {
            try {
              const id = liveSessionIdOf(session)
              if (id !== undefined) this.impl.ensureSessionScope(id)
            } catch {
              // 单个会话失败不影响其它会话。
            }
          }
        } catch {
          // 服务形状不符：跳过补建，后续 session/created 仍会建。
        }
      })
    } catch {
      // 老宿主 / 测试环境没有 inject：只靠 session/created。
    }
  }

  /**
   * Wire the rerank stage to ctx.llm when both it and a model are configured.
   * Uses the documented one-shot shape: GenerateOptions + RequestUserInput,
   * consuming `text-delta` chunks until finish.
   */
          attachRerank(ctx         , config                   )       {
    const llmCfg = config.retrieval?.llm
    if (!llmCfg?.enabled || !llmCfg.model) return
    const llm = ctx.get('llm')   
                                                                                         
                 
    if (!llm?.stream) return
    this.impl.setLlmInvoke(async ({ system, prompt, signal }) => {
      const chunks           = []
      const stream = llm.stream({
        provider: llmCfg.provider || 'deepseek',
        model: llmCfg.model,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: 300,
        temperature: 0,
        signal,
      })
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta' && typeof chunk.textDelta === 'string') chunks.push(chunk.textDelta)
      }
      return chunks.join('')
    })
  }

  save(input                 )                        {
    return this.impl.save(input)
  }

  /** Direct store access for server-side consumers (e.g. the memory panel). */
  get store()              {
    return this.impl.store
  }

  /** Embedding-backend lifecycle, exposed for the memory panel's buttons. */
  embedServerStatus()                                                      {
    return this.impl.embedServerStatus()
  }

  startEmbedServerManually()                                                             {
    return this.impl.startEmbedServerManually()
  }

  stopEmbedServerManually()                                                            {
    return this.impl.stopEmbedServerManually()
  }

  /** Panel: download llama.cpp + the GGML model, then adopt and start them. */
  installVectorBackend(override                                                            )       {
    this.impl.installVectorBackend(override ?? {})
  }

  /** Panel: 模型清单 + 硬件探测 + 按硬件推荐(探测有缓存,只在面板问的时候跑)。 */
  modelsReport(force = false)                                                 {
    return this.impl.modelsReport(force)
  }

  /** Panel: abort an in-flight download. */
  cancelVectorInstall()       {
    this.impl.cancelVectorInstall()
  }

  /** Panel: remove the runtime + model we installed (never the memory store). */
  uninstallVectorBackend()                                                           {
    return this.impl.uninstallVectorBackend()
  }

  /** Panel: delete every record in every scope. */
  wipeAllRecords()                                                   {
    return this.impl.wipeAllRecords()
  }

  search(query             )                       {
    return this.impl.search(query)
  }

  /** 面板「语义检索」:同一套召回排序,只读且带向量通道状态。 */
  searchForPanel(input                                                     )                                                   {
    return this.impl.searchForPanel(input)
  }

  forget(input                                                                              )                                              {
    return this.impl.forget(input)
  }

  list(input                  )                          {
    return this.impl.list(input)
  }

  /** memory_get:按 id 批量取记录。 */
  getByIds(ids          )                 {
    return this.impl.getByIds(ids)
  }

  /** 0.52.0：全作用域反查「旧记录 → 修正它的新记录」（工具层用）。 */
  correctedByMap()                         {
    return this.impl.correctedByMap()
  }

  /** 0.53.0：反查「被哪条记录标记为冲突」（工具层 / 面板用）。 */
  contradictsMap()                           {
    return this.impl.contradictsMap()
  }

  /** 0.53.0：单条 / 批量迁移记忆本体到另一个作用域。 */
  moveRecords(input                               )                                         {
    return this.impl.moveRecords(input)
  }

  /** 面板新建记忆 / 规则。 */
  createRecord(input                                                   )                        {
    return this.impl.createRecord(input)
  }

  /** 面板编辑:新建一条修正版并通过 supersedes 指向旧记录(0.23.0)。 */
  reviseRecord(input                                                   )                                                 {
    return this.impl.reviseRecord(input)
  }

  /** 面板导出:纯文本 + 元数据,不含向量。 */
  exportAll()                                              {
    return this.impl.exportAll()
  }

  /** 面板导入:逐条 save(自动重新嵌入),失败不中断。 */
  importRecords(input         )                                                  {
    return this.impl.importRecords(input)
  }

  /** 设置页显示规则条数。 */
  ruleStats()                                              {
    return this.impl.ruleStats()
  }

  /** 同步列记录(系统提示里的规则段用,不能等异步 list)。 */
  listSync(input                                               )                                             {
    return this.impl.listSync(input)
  }

  /** 面板编辑后立即重建这一条的向量。 */
  reindexRecord(scope             , id        )                   {
    return this.impl.reindexRecord(scope, id)
  }

  /** 维护:重建全部向量(作废旧向量并重新嵌入)。 */
  reindexAll()                                               {
    return this.impl.reindexAll()
  }

  /** 维护:作废全部向量并按当前模型后台重嵌。 */
  reindexAll()                                               {
    return this.impl.reindexAll()
  }

  /** 作用域别名(没有则 undefined)。 */
  scopeName(scope             )                     {
    return this.impl.scopeName(scope)
  }

  /** 作用域用途等元数据(没有则 undefined)。 */
  scopeMeta(scope             )                                              {
    return this.impl.scopeMeta(scope)
  }

  /** 写入 / 更新 / 清空作用域用途(不创建记录)。 */
  describeScope(scope             , description        , by        )                                                  {
    return this.impl.describeScope(scope, description, by)
  }

  /** 设置 / 移除作用域别名(只影响显示与引用,不改变作用域键)。 */
  renameScope(scope             , name                           )                                                {
    return this.impl.renameScope(scope, name)
  }

  /** 作用域目录:名字 / 用途 / 当前可读可写状态(工具 memory_scopes 与面板共用)。 */
  scopeCatalog(agent         )                                                 {
    return this.impl.scopeCatalog(agent)
  }

  /**
   * 归档 / 屏蔽（0.32.0）。
   *
   * 面板通过 `ctx.get('memory')` 拿到的是**这个包装实例**，不是 LocalMemoryService。
   * 0.32.0 的实现只加在 LocalMemoryService 上，包装层没转发，于是真实 profile 里
   * `memory.listBlocks` / `memory.unblock` / `memory.archiveScope` 全是 undefined ——
   * 面板的「解除归档 / 解除屏蔽」和 `/status` 的 blocked 字段于是静默失效，
   * 而单测直接 new LocalMemoryService 所以完全看不见。这一组必须显式转发。
   */
  archiveScope(scope        , by        , note         )                                                 {
    return this.impl.archiveScope(scope, by, note)
  }

  /** 解除项目作用域归档；返回是否真的解除了一条。 */
  restoreScope(scope        )                                                 {
    return this.impl.restoreScope(scope)
  }

  /** 已归档的项目作用域清单（面板 / 目录用）。 */
  archivedProjectScopes()                                                          {
    return this.impl.archivedProjectScopes()
  }

  /** 当前 agent 生效的**全部**屏蔽（会话链 + 工作区级）。 */
  blocksFor(agent         )                                              {
    return this.impl.blocksFor(agent)
  }

  /** 面板 / 诊断：当前 agent 生效的屏蔽清单。 */
  listBlocks(agent         )                                               {
    return this.impl.listBlocks(agent)
  }

  /** 面板：某会话自己的会话级屏蔽（不含父链、不含工作区级）。 */
  sessionBlocks(sessionId        )                                                  {
    return this.impl.sessionBlocks(sessionId)
  }

  /** 面板：某工作区的工作区级屏蔽。 */
  workspaceBlocks(workspace        )                                                    {
    return this.impl.workspaceBlocks(workspace)
  }

  /** 这个作用域当前是否被屏蔽（会话级或工作区级）。 */
  isScopeBlocked(agent         , scope        )          {
    return this.impl.isScopeBlocked(agent, scope)
  }

  /** 这条记录当前是否被屏蔽（作用域级屏蔽也算）。 */
  isRecordBlocked(agent         , record                               )          {
    return this.impl.isRecordBlocked(agent, record)
  }

  /** 解除一条屏蔽（面板 / 工具共用）。 */
  unblock(agent         , match                                              )                                            {
    return this.impl.unblock(agent, match)
  }

  /** 清空某一层级的全部屏蔽。 */
  clearBlocks(agent         , level                                                  )         {
    return this.impl.clearBlocks(agent, level)
  }

  /** Agent 请求屏蔽（0.32.0；审批矩阵在 provider 里）。 */
  requestBlock(agent         , input                                                   )                                                 {
    return this.impl.requestBlock(agent, input)
  }

  /** 注入设置(面板「设置」标签页读它)。 */
  injectSettings()                                                   {
    return this.impl.injectSettings()
  }

  // ---------------------------------------------------------------- 记忆钩子（0.35.0）
  /**
   * 钩子能力必须在这里**逐个转发**：面板与工具拿到的都是本包装实例，
   * 少转一个方法就是 undefined（0.32.0 的归档/屏蔽就整体这样失效过，
   * 而单测直接 new LocalMemoryService 完全看不见）。
   */
  hookSettings()                                                 {
    return this.impl.hookSettings()
  }

  updateHookSettings(patch         )                                                       {
    return this.impl.updateHookSettings(patch)
  }

  listHooks()                                              {
    return this.impl.listHooks()
  }

  getHook(id        )                                            {
    return this.impl.getHook(id)
  }

  saveHook(input                                               )                                             {
    return this.impl.saveHook(input)
  }

  deleteHook(id        )          {
    return this.impl.deleteHook(id)
  }

  approveHook(id        )          {
    return this.impl.approveHook(id)
  }

  revokeHookApproval(id        )          {
    return this.impl.revokeHookApproval(id)
  }

  hookPendingApproval(id        )          {
    return this.impl.hookPendingApproval(id)
  }

  requestHookApproval(
    agent         ,
    id        ,
    options                                                           ,
  )                                                        {
    return this.impl.requestHookApproval(agent, id, options)
  }

  /** 最近一次钩子审批被拒时用户填写的原因（0.50.0）。 */
  hookRejectReason()                     {
    return this.impl.hookRejectReason()
  }

  runHooks(phase                                               , input                                               )                                             {
    return this.impl.runHooks(phase, input)
  }

  /** 试跑指定钩子（绕过审批门禁，不写记忆、不记统计）。 */
  runHookTrial(id        , input                                                   )                                                 {
    return this.impl.runHookTrial(id, input)
  }

  parseForInject(records                                                     , sessionId         )                                                   {
    return this.impl.parseForInject(records, sessionId)
  }

  /** 0.40.0：同一批 before-inject 钩子也跑在工具结果（摘要 / 正文）上。 */
  parseForToolResult(
    items                                                         ,
    options                                                         ,
  )                                                       {
    return this.impl.parseForToolResult(items, options)
  }

  /** 0.40.0：重置一条钩子的累计统计（不动代码与批准指纹）。 */
  resetHookStats(id        )                                                   {
    return this.impl.resetHookStats(id)
  }

  /** 0.40.0：钩子逐次调用审计（内存环，最新在前）。 */
  hookCallLog(query                                                   )                                                {
    return this.impl.hookCallLog(query)
  }

  /** 面板改设置:落盘后广播,注入半边下一步就能按新设置跑。 */
  updateInjectSettings(patch         )                                                   {
    const next = this.impl.updateInjectSettings(patch)
    try {
      this.ctx.emit('memory/inject-settings', next)
    } catch { /* 广播失败不影响设置本身 */ }
    return next
  }

  /** 注入半边注册审计 sink；Cordis 服务必须显式转发，否则面板拿到的是 undefined。 */
  attachInjectAudit(sink                                                        )       {
    this.impl.attachInjectAudit(sink)
  }

  /** 按 sink 身份解绑（插件半边卸载/热重载）。 */
  detachInjectAudit(sink          )       {
    this.impl.detachInjectAudit(sink)
  }

  /** 旧接口：审计条目数组。 */
  injectAudit(sessionId         )                                                {
    return this.impl.injectAudit(sessionId)
  }

  /** v2 审计分页查询。 */
  injectAuditPage(query          )                                                    {
    return this.impl.injectAuditPage(query)
  }

  /** 审计容量/丢弃/写入错误。 */
  injectAuditStats()                                                     {
    return this.impl.injectAuditStats()
  }

  /**
   * 当前 agent 上下文 → 默认合并读取范围(会话 + 项目 + global,按开关与 key 去重)。
   * 工具与召回注入都走它,保证与 `resolveWriteScope` 是同一套口径。
   */
  resolveReadScopes(agent         )                {
    return this.impl.resolveReadScopes(agent)
  }

  /** 显式「可见范围」覆盖(undefined = 未设置);工具用它判断是否限制 memory_get。 */
  visibleScopes(agent         )                            {
    return this.impl.visibleScopes(agent)
  }

  /** 完整可见域(等级 + 每个 scope 的类型白名单 + 来源)。0.20 起永远有值。 */
  visibilityPolicy(agent         )                                                     {
    return this.impl.visibilityPolicy(agent)
  }

  /** 可见范围 = 可操作范围:写入/删除前用它判断一个 scope 是否可操作。 */
  isScopeOperable(agent         , scope        )          {
    return this.impl.isScopeOperable(agent, scope)
  }

  /** 某个作用域是否可读(0.23.0 的 read 开关)。 */
  isScopeReadable(agent         , scope        )          {
    return this.impl.isScopeReadable(agent, scope)
  }

  /** 某个作用域是否可写(0.23.0 的 write 开关)。 */
  isScopeWritable(agent         , scope        )          {
    return this.impl.isScopeWritable(agent, scope)
  }

  /** 统一授权判定(0.24.0)：read/write/delete/discover 的唯一规则出口。 */
  authorize(agent         , request                                                )                                              {
    return this.impl.authorize(agent, request)
  }

  /** 一次解析、多次判定(检索逐条过滤用)。 */
  accessEvaluator(agent         )                                                    {
    return this.impl.accessEvaluator(agent)
  }

  /** 当前工作区 key(= 会话 cwd 解析出的 project scope)。 */
  workspaceKeyFor(agent         )                                                    {
    return this.impl.workspaceKeyFor(agent)
  }

  /** 面板:当前工作区绑定的作用域。 */
  workspaceBindings(agent         )                                                      {
    return this.impl.workspaceBindings(agent)
  }

  /** 面板:默认范围的基础集合(会话 + 项目 + global),不含工作区绑定。 */
  defaultScopes(agent         )                                                  {
    return this.impl.defaultScopes(agent)
  }

  /** 面板:设置当前工作区绑定的作用域。 */
  setWorkspaceBindings(agent         , scopes                   )                                                         {
    return this.impl.setWorkspaceBindings(agent, scopes)
  }

  /** 某个 scope 下允许的记忆类型(undefined = 不限制)。 */
  visibleKinds(agent         , scope        )                                                 {
    return this.impl.visibleKinds(agent, scope)
  }

  /** 一条记录是否落在当前可见域内。 */
  isRecordVisible(agent         , scope        , kind        )          {
    return this.impl.isRecordVisible(agent, scope, kind)
  }

  /** 面板:读取某会话自己的可见域(null = 未设置)。 */
  sessionVisibility(sessionId        )                                                      {
    return this.impl.sessionVisibility(sessionId)
  }

  /** 面板:设置/清除某会话的可见域(null = 恢复默认)。 */
  setSessionVisibility(sessionId        , config                                                           )                                                         {
    return this.impl.setSessionVisibility(sessionId, config)
  }

  /** 注入半边:下一次 pre-step 要注入的可见域变更通知(取走即删)。 */
  takeVisibilityNotice(agent         )                                                         {
    return this.impl.takeVisibilityNotice(agent)
  }

  /** 面板「记忆权限」:某会话当前有效授权(含父会话继承)。 */
  sessionGrants(sessionId        )                                                  {
    return this.impl.sessionGrants(sessionId)
  }

  /** 注入半边:下一次 pre-step 要注入的权限变更通知(取走即删)。 */
  takePermissionNotice(agent         )                                                         {
    return this.impl.takePermissionNotice(agent)
  }

  /** 面板:每个 scope 下按类型统计条数。 */
  scopeKindStats()                                                   {
    return this.impl.scopeKindStats()
  }

  /** 普通限制:范围外访问审批(挂起,等面板回答)。 */
  requestOutOfScope(agent         , input                                                        )                                                      {
    return this.impl.requestOutOfScope(agent, input)
  }

  /** Agent 主动申请范围外作用域的会话权限（0.24.0 / D3）。 */
  requestScopeGrants(agent         , input                                                         )                                                       {
    return this.impl.requestScopeGrants(agent, input)
  }

  /** 当前会话（含父链）的有效授权。 */
  grantList(agent         )                                              {
    return this.impl.grantList(agent)
  }

  /** 子代理授权（0.48.0）：当前会话有效权限全集。 */
  effectiveScopePermissions(agent         )                                                              {
    return this.impl.effectiveScopePermissions(agent)
  }

  /** 子代理授权（0.48.0）：拆分父权限子集 / 超出部分。 */
  planSubagentGrants(agent         , requested                                                          )                                                       {
    return this.impl.planSubagentGrants(agent, requested)
  }

  /** 子代理授权（0.48.0）：落盘子会话授权上限 + 父会话保留。 */
  commitSubagentGrants(parentAgent         , childSessionId        , grants                                                           , options                                                            )                                                         {
    return this.impl.commitSubagentGrants(parentAgent, childSessionId, grants, options)
  }

  /** 子代理授权（0.48.0）：读取某会话的授权上限。 */
  delegationCap(sessionId        )                                                  {
    return this.impl.delegationCap(sessionId)
  }

  /** 面板：撤销一条会话授权。 */
  revokeGrant(sessionId        , id        )          {
    return this.impl.revokeGrant(sessionId, id)
  }

  /** 最近的审批 / 授权生命周期事件（不含正文）。 */
  approvalAuditList(limit         )                                                      {
    return this.impl.approvalAuditList(limit)
  }

  /** 面板:当前待审批列表。 */
  pendingVisibilityApprovals(sessionId         )                                                               {
    return this.impl.pendingVisibilityApprovals(sessionId)
  }

  /** 侧边栏阻塞提醒:待审批的轻量快照(不带条目正文)。 */
  pendingVisibilityApprovalPresence(sessionId         )                                                                      {
    return this.impl.pendingVisibilityApprovalPresence(sessionId)
  }

  /** 面板:回答一条待审批(可带逐条勾选的 allowedIds 与拒绝原因)。 */
  answerVisibilityApproval(id        , outcome                             , allowedIds                    , reason         )          {
    return this.impl.answerVisibilityApproval(id, outcome, allowedIds, reason)
  }

  /** 写路径默认 scope(省略 scope 时落到哪)。 */
  resolveWriteScope(agent         , requested         )              {
    return this.impl.resolveWriteScope(agent, requested)
  }

  /** 当前项目 key(会话 cwd 优先)。工具层解析 `scope:'project'` 时用它,口径与读写一致。 */
  projectKeyFor(agent         )              {
    return this.impl.projectKeyFor(agent)
  }

  /** 作用域清单(名字 + 条数),面板 /status 与 memory_list 共用。 */
  scopeStats()                                               {
    return this.impl.scopeStats()
  }

  /** 作用域清单的一行文字;SCOPE_LIMIT 错误提示里会带上它。 */
  scopeInventory(limit         )         {
    return this.impl.scopeInventory(limit)
  }

  /** 把磁盘上已有的 scope 全部发现并加载(读 "all" / 面板枚举前调用;带 3 秒缓存)。 */
  discoverScopes()                                                   {
    return this.impl.discoverScopes()
  }

  /** 当前进程已知的 scope 键(只读,不触发发现)。 */
  knownScopes()                                                {
    return this.impl.knownScopes()
  }
}

export function apply(ctx         , config                    = {}) {
  class ScopedMemoryService extends CordisMemoryService {
    constructor(ctx2         ) {
      super(ctx2, config)
      // 写路径默认口径来自 tools 小节(defaultScope 缺省 = 会话)。项目键**只在显式配置**
      // 时才固定下来;缺省由每次调用的 `session.header.cwd` 解析(那才是工作区)。
      // 以前这里写成 `?? project:${process.cwd()}`,而 DSH 服务进程的 cwd 是 profile 目录,
      // 等于把"当前项目"钉成了 profile —— 项目级记忆于是跨项目混在一起。
      const tools = (config                                                                                          ).tools
      if (tools?.projectScope !== undefined) this.impl.setProjectScope(tools.projectScope               )
      if (tools?.defaultScope !== undefined) this.impl.setDefaultScope(tools.defaultScope)
    }
  }
  ctx.plugin(ScopedMemoryService)
}

/**
 * 从宿主的 session 对象取出「需要建立作用域」的会话 id（0.30.0）。
 *
 * 只给顶层会话建：子 Agent 沿用父会话的记忆作用域（见 `resolveCurrentScopes`），
 * 单独建只会制造一批空的作用域。形状兼容 `session.id` 与 `session.header.id`。
 */
function liveSessionIdOf(session         )                     {
  const value = session                                                                             
  const raw = typeof value?.id === 'string' && value.id !== ''
    ? value.id
    : value?.header?.id
  if (typeof raw !== 'string' || raw === '') return undefined
  if (value?.header?.origin === 'subagent') return undefined
  return raw
}


//# sourceURL=source/memory-local/src/apply.ts