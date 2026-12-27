/** Offline DSH workspace v3 migration. Preview unless --out names a NEW store. */
import { createHash } from 'node:crypto'
import { constants, copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { WORKSPACE_PREFIX, canonicalWorkspacePath, isAbsoluteWorkspacePath, projectScopeIdentity } from '../source/memory-local/src/scope.ts'

const hash = key => createHash('sha1').update(key).digest('hex')
const json = file => JSON.parse(readFileSync(file, 'utf8'))

// 只迁移唯一主目录。额外目录也计入冲突检测，永远不因出现在环境中而自动获得权限。
function plan(data, only) {
  if (data.unit?.name !== 'workspace' || data.unit.version !== 3 || data.global?.pendingMutation) {
    throw new Error('需要完整、无待处理变更的 DSH workspace v3 快照')
  }
  const { workspaces, environments } = data.tables
  const owners = new Map()
  const primary = new Map()
  for (const [id, workspace] of Object.entries(workspaces)) {
    const resources = environments[workspace.defaultEnvironmentId]?.resources
    if (!/^[a-zA-Z0-9_-]+$/u.test(id) || !Array.isArray(resources) || !resources.length) throw new Error(`无效工作区：${id}`)
    for (const resource of resources) {
      if (resource.kind !== 'dir' || !isAbsoluteWorkspacePath(resource.path)) throw new Error(`无效环境：${id}`)
      const path = projectScopeIdentity(resource.path)
      if (!owners.has(path)) owners.set(path, new Set())
      owners.get(path).add(id)
    }
    primary.set(id, canonicalWorkspacePath(resources[0].path))
  }
  const mapping = new Map()
  const shared = [...owners].filter(([, ids]) => ids.size > 1).map(([path, ids]) => ({ path, ids: [...ids] }))
  for (const [id, path] of primary) {
    if (only.length && !only.includes(id)) continue
    if (owners.get(projectScopeIdentity(path)).size === 1) mapping.set(`project:${path}`, WORKSPACE_PREFIX + id)
  }
  for (const id of only) {
    if (![...mapping.values()].includes(WORKSPACE_PREFIX + id)) throw new Error(`工作区不存在或主目录有歧义：${id}`)
  }
  return { mapping, shared }
}

// 每种文件只改已知的键字段，不对正文、脚本、标题或审计日志做字符串替换。
function rewriteState(file, value, key) {
  const rows = list => list.map(item => {
    if (typeof item === 'string') return key(item)
    return { ...item, scope: key(item.scope) }
  })
  if (file === 'scopes.json') return Object.fromEntries(Object.entries(value).map(([scope, item]) => [key(scope), item]))
  if (file === 'hooks.json') {
    for (const hook of value.hooks) if (hook.scopes) hook.scopes = rows(hook.scopes)
  } else if (file === 'archive/project.json') value.entries = rows(value.entries)
  else if (file.startsWith('scope-meta/')) value.scope = key(value.scope)
  else if (file.startsWith('blocks/')) {
    if (file.startsWith('blocks/workspace/')) value.key = key(value.key)
    value.blocks = rows(value.blocks)
  } else {
    if (file.startsWith('bindings/')) value.workspace = key(value.workspace)
    if (value.scopes) value.scopes = rows(value.scopes)
    if (value.grants) value.grants = rows(value.grants)
  }
  return value
}

export function migrate({ store, workspace, out, only = [] }) {
  const root = realpathSync(store)
  const { mapping, shared } = plan(json(workspace), only)
  const names = new Map()
  const targets = new Set(mapping.values())
  const key = scope => {
    if (targets.has(scope)) throw new Error(`已有目标键，拒绝合并：${scope}`)
    return mapping.get(scope) ?? scope
  }
  for (const [from, to] of mapping) {
    const a = hash(from), b = hash(to)
    for (const ext of ['jsonl', 'vec']) names.set(`projects/${a}.${ext}`, `projects/${b}.${ext}`)
    names.set(`scope-meta/${a}.json`, `scope-meta/${b}.json`)
    for (const folder of ['bindings', 'blocks/workspace']) {
      names.set(`${folder}/${a.slice(0, 20)}.json`, `${folder}/${b.slice(0, 20)}.json`)
    }
  }
  const destinations = new Set(names.values())
  const files = []
  const changes = []
  function scan(prefix = '') {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const file = prefix + entry.name
      if (file.endsWith('.lock') || file.endsWith('.tmp')) throw new Error(`请停机并检查临时文件：${file}`)
      if (entry.isDirectory()) { scan(file + '/'); continue }
      if (!entry.isFile()) throw new Error(`拒绝链接或特殊文件：${file}`)
      if (destinations.has(file)) throw new Error(`目标已存在：${file}`)
      const source = join(root, file)
      const dest = names.get(file) ?? file
      let text
      if (file !== dest && file.endsWith('.jsonl')) {
        text = readFileSync(source, 'utf8').split('\n').map(line => {
          if (!line.trim()) return line
          const record = JSON.parse(line)
          if (`projects/${hash(record.scope)}.jsonl` !== file) throw new Error(`记录与文件名不符：${file}`)
          return JSON.stringify({ ...record, scope: key(record.scope) })
        }).join('\n')
      } else if (['scopes.json', 'hooks.json', 'archive/project.json'].includes(file) ||
        (file.endsWith('.json') && ['scope-meta/', 'visibility/', 'grants/', 'bindings/', 'blocks/workspace/', 'blocks/session/'].includes(prefix))) {
        const value = json(source)
        const before = JSON.stringify(value)
        const updated = rewriteState(file, value, key)
        if (before !== JSON.stringify(updated)) text = JSON.stringify(updated, null, 2) + '\n'
      }
      if (text !== undefined || file !== dest) changes.push({ file, dest })
      files.push({ source, dest, text })
    }
  }
  scan()
  if (out !== undefined) {
    // 解析父目录的符号链接；mkdir 非递归且排他，永不复用既有目录。
    const dest = join(realpathSync(dirname(resolve(out))), basename(resolve(out)))
    if (dest === root || dest.startsWith(root + sep)) throw new Error('输出不能位于源库内')
    mkdirSync(dest, { mode: 0o700 })
    for (const file of files) {
      const target = join(dest, file.dest)
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      if (file.text === undefined) copyFileSync(file.source, target, constants.COPYFILE_EXCL)
      else writeFileSync(target, file.text, { flag: 'wx', mode: 0o600 })
    }
  }
  return { dryRun: out === undefined, mapping: Object.fromEntries(mapping), shared, changes, out }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const string = { type: 'string' }
  const { values } = parseArgs({ options: { store: string, workspace: string, out: string, only: { ...string, multiple: true } } })
  if (!values.store || !values.workspace) throw new Error('需要 --store <离线库> --workspace <workspace.json> [--only <ID>] [--out <新目录>]')
  console.log(JSON.stringify(migrate(values), null, 2))
}
