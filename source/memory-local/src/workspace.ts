import { projectScopeIdentity, WORKSPACE_PREFIX } from './scope.ts'

/** 只借用宿主的同步读接口；旧宿主没有环境，仍使用路径域。 */
interface Workspace {
  id?: string
  path?: string
  defaultEnvironmentId?: string
}
export interface WorkspaceRegistry {
  resolveBySession?(id: string): Workspace | undefined
  list?(): readonly Workspace[]
  environments?: { get(id: string): { resources: readonly { kind: string; path: string }[] } | undefined }
}

type Header = { origin?: string; parentSession?: string }

/** 先查真实归属；未单独登记的子代理/侧聊跟随父链，普通 fork 不继承项目。 */
export function workspaceOwner(
  registry: WorkspaceRegistry | undefined,
  sessionId: string,
  header?: Header,
  lookup?: (id: string) => unknown,
): string | undefined {
  if (typeof registry?.resolveBySession !== 'function') return undefined
  const seen = new Set<string>()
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
    const current = header ?? (lookup?.(id) as { header?: Header } | undefined)?.header
    if (current?.origin !== 'subagent' && current?.origin !== 'side') break
    id = current.parentSession ?? ''
    header = undefined
  }
  return undefined
}

/** undefined 表示无法判定。不要把异步 resolveByPath 的 Promise 当作存在性。 */
export function workspacePresence(registry: WorkspaceRegistry | undefined, scope: string): boolean | undefined {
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
