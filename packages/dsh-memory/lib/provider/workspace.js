import { projectScopeIdentity, WORKSPACE_PREFIX } from './scope.js'

/** 只借用宿主的同步读接口；旧宿主没有环境，仍使用路径域。 */













/** 先查真实归属；未单独登记的子代理/侧聊跟随父链，普通 fork 不继承项目。 */
export function workspaceOwner(
  registry                               ,
  sessionId        ,
  header         ,
  lookup                          ,
)                     {
  if (typeof registry?.resolveBySession !== 'function') return undefined
  const seen = new Set        ()
  let id = sessionId
  while (id && !seen.has(id)) {
    seen.add(id)
    const owner = registry.resolveBySession(id)
    if (owner) {
      // 旧版也可能提供 resolveBySession，但还没有多目录环境。
      if (!owner.defaultEnvironmentId) return undefined
      if (!owner.id) throw new Error('workspace registry returned an owner without id')
      return WORKSPACE_PREFIX + owner.id
    }
    const current = header ?? (lookup?.(id)                                   )?.header
    if (current?.origin !== 'subagent' && current?.origin !== 'side') break
    id = current.parentSession ?? ''
    header = undefined
  }
  return undefined
}

/** undefined 表示无法判定。不要把异步 resolveByPath 的 Promise 当作存在性。 */
export function workspacePresence(registry                               , scope        )                      {
  if (!scope.startsWith('project:')) return undefined
  const items = registry?.list?.()
  if (!Array.isArray(items)) return undefined
  if (scope.startsWith(WORKSPACE_PREFIX)) {
    if (items.some(item => WORKSPACE_PREFIX + item.id === scope)) return true
    return items.every(item => item.id && item.defaultEnvironmentId) ? false : undefined
  }
  const path = projectScopeIdentity(scope.slice('project:'.length))
  let unknown = false
  for (const item of items) {
    if (item.defaultEnvironmentId) {
      const resources = registry?.environments?.get(item.defaultEnvironmentId)?.resources
      if (!Array.isArray(resources)) unknown = true
      else if (resources.some(r => r.kind === 'dir' && projectScopeIdentity(r.path) === path)) return true
    } else if (item.path) {
      if (projectScopeIdentity(item.path) === path) return true
    } else unknown = true
  }
  return unknown ? undefined : false
}


//# sourceURL=source/memory-local/src/workspace.ts
