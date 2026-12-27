# DSH 多目录项目：离线迁移与回退

旧库以 `project:<绝对路径>` 标识目录。新版本默认通过 `workspaceRegistry.resolveBySession` 查询归属，使用 `project:workspace:<id>`；`project` 指当前项目，`directory:<绝对路径>` 等价于显式目录键。目录不决定项目授权。普通 fork 查自己的归属，未登记的子代理与侧聊沿父链查找。无登记、旧版宿主或配置 `workspaceIdentity: path` 时仍按原来的 cwd 规则。

## 先选择策略

- 从零开始：保留旧目录域，新工作区单独积累记忆。按需要显式授权或绑定旧域。绑定会改变默认范围；仅需只读时使用会话权限的读写开关。
- 希望原项目继续使用旧数据：在首次用 ID 键写入之前，按下文离线迁移。若无法立即迁移，先在插件顶层配置 `workspaceIdentity: path`。旧模式下同路径仍然可能共用记忆。
- 新旧两个项目键都已有数据时工具拒绝覆盖；不要删除目标来强行重跑。用 `--only` 限定其他安全项目，冲突项单独审核。

## 生成副本

1. 停止所有共用该库的进程。备份整个 `storeDir`、宿主工作区快照及配置。使用同一宿主的 JSON v3 快照，不支持直接读取 SQLite。请在本仓库根目录用 Node.js ≥22.13 执行，路径仅为示例。
2. 先预览，检查 `mapping`（候选目录键到工作区键）、`shared`（重复出现的目录）、`changes`（受影响的文件）。报告含本地路径，不要公开。

```sh
node --experimental-strip-types tools/migrate-workspaces.mjs --store /backup/store --workspace /backup/workspace.json
```

3. **确认历史归属与权限**。快照只能说明当前归属，不能证明路径是否曾被别的项目使用。工具只映射唯一主目录；同一路径出现在多个工作区（含附加目录）时保留旧键。未匹配的历史目录、仅附加目录和非规范旧拼写不会猜测归属。可重复传 `--only <工作区ID>` 选择项目；未传则处理所有无歧义的主目录。预览和执行要使用相同的选择。

```sh
node --experimental-strip-types tools/migrate-workspaces.mjs --store /backup/store --workspace /backup/workspace.json --out /backup/store-by-id
```

4. `--out` 必须是源库以外、父目录存在的新目录。不要使用仍有写入的库；遇锁、临时文件、链接、目标冲突或解析错误时停止。只有退出成功的副本可用，I/O 失败可能留下未完成目录。不会改原库或自动切换配置。
5. 核对新库，设置 `storeDir` 指向副本，使用 `workspaceIdentity: auto`，再启动。检查同项目两次新建会话、不同项目共用路径时的默认域、已授权范围及屏蔽。

记录 ID、正文、代次与向量保留；重算文件名，更新记录、元数据、别名、归档、绑定、可见范围、授权及委派上限、屏蔽和钩子过滤中的作用域键。跨项目的已绑定和已授权引用也会跟随映射；未必符合你现在的隔离要求，切换前请审阅。不会替换脚本正文、审计历史、宿主配置或库外文件中的路径（例如 `inject.extraScopes`）。

## 回退

停机后保留新库以便核对新增记录，将 `storeDir` 指回原库，设 `workspaceIdentity: path`，再启动。副本产生的新写入不会自动回流。无需降级 DSH 或改写宿主工作区数据。
