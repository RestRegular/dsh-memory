# 更新日志

本项目的版本记录。安装 id 与 npm 版本一一对应。

## 未发布 — DSH 多目录项目记忆（#14）

- 按工作区 ID 区分项目，统一读写、默认绑定、屏蔽、面板与行为召回。仅改变环境目录不扩大权限。
- 项目归档改用同步工作区/环境快照，未知状态不改变归档，不再误判异步路径查询。
- 旧目录域保留；切换前可用 `workspaceIdentity: path` 延用旧模式。`tools/migrate-workspaces.mjs` 默认只预览，指定新目录后才生成迁移副本。

## 0.61.1 — 修掉「两个 project:rio-mem」：别名被套上 `project:` 前缀造出的幽灵作用域

- **问题**：项目作用域的身份是 `project:<绝对路径>`，别名只管显示。但代码把任何非空
  `project:<值>` 都当合法项目键 —— 模型把项目别名 `rio-mem` 套成 `project:rio-mem` 写入后，
  落了一个**幽灵作用域**：它的键是相对名 `project:rio-mem`，显示名恰好也叫
  `project:rio-mem`，与真实域 `project:D:\repositories\rio-mem`（别名 `rio-mem`）在面板 /
  作用域目录里撞成两行同名。记忆与授权分裂到两个域，读写互相看不到。
- **修法**：
  - `canonicalScope` 对 `project:<非绝对路径>` 先按别名、再按 `projectScopeIdentity` 折叠回
    真实项目键 —— 写入 / 检索 / 授权申请所有路径统一收敛，不再造新幽灵域。
  - `reconcileScopes` 把别名型幽灵域与真实域归到同一 identity 组并合并；`MemoryStore.dropScope`
    在搬空后**连磁盘文件一起删**再从内存清单摘除（否则 flush 不再遍历它，文件残留、下次
    启动又读回来，面板仍显示一条 0 条的幽灵行）。
- **回归守卫**：`scope-path-variants` 新增两例 —— `project:<别名>` 写入落在真实键、不追加幽灵域；
  reconcile 后幽灵文件删除、目录只剩真实项目域。本机幽灵域（1 条）已合并回真实域（23→24 条），
  原文件备份在 `D:\repositories\_rio_mem_scope_backup_20261219`。

## 0.60.2 — 自动注入上下文统一加「与用户需求无关」来源前缀

- **所有插件自动注入的默认上下文都带同一行来源标记**：`【本提示由记忆系统自动注入，与用户需求无关】`。
  覆盖系统提示常驻段（记忆使用策略 / 硬性规则 / 流程索引）与每轮追加的上下文消息
  （召回 / 会话摘要 / 规则增量 / 轮末提醒 / 权限变更通知）。模型一眼能分清「用户本轮要求」
  与「记忆系统顺带给的参考」，不把记忆正文里当年写下的句子当成当前指令。
- **一条消息只包一次**：前缀加在 `agent/pre-step` 拼装完 `parts` 后的**唯一出口**，
  以及三个 `systemPrompt.section` 回调的返回值上；`renderRecallBlock` / `renderDigest` /
  `renderRules` 等渲染纯函数保持纯净，历史规则增量解析、会话级 `lastText` 去重、token 预算
  与提示词迁移都不受影响。`markAutoInjected` 对空文本与已标记文本幂等。
- **前缀不是可改提示词**：它不进 `BUILTIN_PROMPTS`、`LEGACY_PROMPTS` 或 `settings.json`，
  因此 0.60.0 的「默认提示词留空 / 填入默认提示词」与 0.60.1 的历代默认迁移照旧；
  各通道表头仍由各自的 prompt 设置控制。审计里策略 / 规则 / 轮末 / 权限通知的字数与哈希
  改为记录**实际带前缀进入上下文**的那份文本。
- 回归守卫：`prompts.test.ts` 锁常量与幂等；`apply-audit.test.ts` 走真实 pre-step，
  断言上下文消息、三个系统提示段、自定义提示词场景与审计哈希都恰好带一次前缀。

## 0.60.1 — 迁移要认**历代**默认文案：只比对当前默认，老机器上那份会被当成「自定义」

- **问题**：0.60.0 的迁移只把「逐字节等于**当前**内置默认」的提示词折回空串。但 0.45.0~0.59.x 里默认文案
  改过三轮（0.45.0 初版 / 0.49.0 压缩版 / 0.59.0 加了作用域检索那段），从 0.45.0 时代装起、之后没动过
  提示词的机器，磁盘上躺的是**当年那版** —— 逐字节不等于今天的常量，迁移会把它当成用户自定义永远留着。
  实测本机 `settings.json` 就是这样：policy 段 2807 字符（今天的默认 998 字符），organize 段 581 字符
  （今天 561，多一句「严禁对本会话限制范围外的作用域造成影响」），recall / digest / rules / procedures /
  turnEnd 也全是 0.45.0 那代。
- **修法**：`inject-prompts.ts` 新增 `LEGACY_PROMPTS`，按通道列出历代发出去过的默认文案（从 git 历史
  `fd574b3` / `3b1777f` / `da3047b` 三代里取，逐字节去重），`dropBuiltinPrompts` 判定面 = 当前默认 ∪ 历代默认。
  判据仍是**逐字节相等**，只折「不可能是用户改出来的」值，真正自定义过的一个字都不动。
- 回归守卫：迁移用例改用 `LEGACY_PROMPTS` 里的旧文案（不是今天的默认）构造老 `settings.json`，同时断言
  自定义值原样保留；用本机真实 `settings.json` 副本实跑确认 policy / digest / rules / procedures / turnEnd /
  organize 全部折空，只剩确实改过的那条留在设置里。
## 0.60.0 — 提示词默认留空 + 「填入默认提示词」按钮：把「没写过」和「写的就是默认」分开

- **默认值改成空串**：设置里那 11 个提示词字段（每轮召回 / 印象形态 / 会话摘要的正文 + 标签索引 +
  索引结尾 / 记忆使用策略 / 硬性规则常驻段 + 变更提醒 / 流程索引 / 轮末提醒 / 整理记忆）出厂状态一律
  **留空**，空 = 用内置默认。以前是把内置文案直接铺进 `settings.json`，于是每个框里都躺着一份
  「看起来像自己写的」默认文案 —— 分不清哪些是用户真改过的，内置文案更新也传不到已经落盘的配置。
- **每段提示词下面多一排动作**：**填入默认提示词**（把当前内置文案写进设置，之后可在此基础上改）、
  **清空**（写回空串，重新变成「用内置默认」），外加一句状态说明直说现在吃的是哪种：
  `留空：注入时使用内置默认提示词` / `当前内容与内置默认一致（已写入设置）` / `使用设置里的这段文本`。
  已等于默认时按钮置灰，避免点了看不出差别。
- **一份文案，两处用**：按钮填的是新增接口 `GET /memory/api/settings/defaults` 发的那份常量
  （`inject-prompts.ts` 里的 `BUILTIN_PROMPTS`），与注入路径的 `resolvePrompt` 用的是同一份文本，
  不会出现「面板填进去的」和「留空时实际注入的」两套。
- **注入行为不变**：空串 / 纯空白仍在渲染时由 `resolvePrompt` 折成内置默认 —— 留空不会让某条通道
  静默失效，老 `settings.json` 不升级也能照常注入。
- **一次性迁移**：升级时把磁盘上**逐字节等于旧内置默认**的提示词折回空串，真正自定义过的原样保留；
  迁移结果写回 `settings.json` 并落 `<storeDir>/.prompts-defaulted` 标记。标记是必要的 —— 否则你后来点
  「填入默认提示词」显式写进去的文案（正好等于内置默认）会在下次启动时被当成「没写过」再抹掉。
  （0.60.1 起判定面扩到历代默认文案，见上。）
- **设置层不再折默认**：`normalizeInjectSettings` 现在只把「非字符串 / 纯空白」落成空串，不再替换成
  默认文案；`defaultInjectSettings.organize.prompt` 也从默认文案改成空串（整理记忆的发出去时照旧回退，
  `organizeMemoryPrompt` 里的空串回退逻辑不动）。
- 回归守卫：`inject-settings.test.ts` 的 0.45.0 用例改写成 0.60.0 口径（设置默认全空 + 内置文案全非空 +
  脏数据落空串），新增一次性迁移用例（默认文案折回空串、自定义保留、迁移后显式写入的默认文案不再被动）；
  `prompts.test.ts` 新增 `BUILTIN_PROMPTS` 与注入常量逐字段一致性用例；`settings-api.test.ts` 新增
  `/settings/defaults` 用例、GET 默认值改判空串；`client-render.test.ts` 的设置页用例改为断言「默认全空 +
  每个字段都有填入默认 / 清空按钮 + 点填入把内置文案写进设置并自动保存」。全套 795 例全过。
## 0.59.0 — 按作用域用途语义检索：Agent 不用把几百个作用域读进上下文再自己找

- **新参数**：`memory_scopes({ action: "list", query: "发布流程的坑" })` —— 带 `query` 时
  目录不再是「按条数 / 更新时间排的全量清单」，而是按**作用域用途描述**的相关度排好序的前 N 个
  （默认 10，`limit` 可调）。排序面是**整个目录**，不是默认 limit 的那 50 条：547 个作用域里
  真正的目标常常排在条数 / 时间排序的末尾，只在首页里找等于没找。
- **为什么是词法不是向量**：目录是几百条几十字的短文档，一次全量嵌入在 CPU 上是秒级，而目录
  工具是交互路径；短文档之间的语义区分度也远不如长记忆正文。所以检索走 IDF + 中文 bigram
  （与 `memory_search` 同一套 `tokenize` / `lexicalScore`），**不依赖向量后端** ——
  没装、正在下载、熔断中都照常工作，也不需要为目录单独维护一份向量索引。
- **同义扩展**：词法之外补一层本地同义词组（发版 ↔ 发布 ↔ 上线 ↔ release、踩坑 ↔ 问题 ↔
  报错 ↔ bug、部署 ↔ 安装 ↔ install、检索 ↔ 搜索 ↔ 召回、归档 ↔ 冻结、屏蔽 ↔ 降噪…），
  按**查询词**算覆盖度而不是按扩展集整体占比 —— 说「部署」时用途里只写「安装」的那个域
  也算满分命中，而不是被摊薄成 1/4 砍掉。
- **结果可解释**：每条命中带 `match.score`（相关度）与 `match.matched`（实际命中的词，
  按在用途里出现的先后排序、最多 6 个），渲染成「相关度 1.63 · 命中「发布、发版、release」」。
  纯同义命中的条目标 `synonymOnly`，渲染成「同义扩展，非字面命中」—— 模型据此判断「真相关」
  还是「沾边」，不会看到一个排序就默认相关。
- **模板文案不参与检索**：目录项新增 `descriptionSource`（`custom` / `default`），检索面
  只用**人写的用途**。这条是被真实目录逼出来的：534 个作用域里 501 个是归档会话，用途都是
  系统写入的那同一句「会话作用域：仅本会话可见的过程记忆…」，让它进检索面等于"命中一个
  就等于命中整类"——实测查「记忆作用域权限」被 511 条模板文案灌满，真正的目标被挤出前 5。
  判定同时看三种情况：没写过（回落到默认描述）、`createdBy: system`（系统自动建的会话域
  把默认描述**原样写进了** scope-meta，只看空串不够）、写的就是该类型默认描述。没写用途的
  作用域仍然出现在全量目录里，也仍然靠**别名与作用域键**被检索到，只是不靠模板文案。
- **边界不变**：范围外作用域照样只给名字 + 用途（不给条数、正文、初始记录），确认相关后再
  `action="request"` 申请；`includeOutOfScope: false` 时检索面也只剩范围内的。零命中时
  渲染成「没有作用域的用途与「X」匹配（已比对 N 个作用域）」而不是「当前没有可列出的作用域」。
- **注入提示**：「记忆使用策略」常驻段加一条 —— 不知道某类记忆记在哪个域时先用
  `memory_scopes({ action: "list", query })` 检索，别把整个目录读进上下文。
- 回归守卫：新增 `scope-search.test.ts` 11 例（排序、无关项不出现、同义扩展与
  `synonymOnly` 标记、作用域键与别名可检索、limit / omitted、空查询、单字弱命中不放大、
  同分时范围内优先、整串命中的加成），`scopes.test.ts` 新增 7 例（检索分支的排序 / 默认
  limit / 范围外不泄露条数与正文 / `includeOutOfScope` / 零命中文案 / 空白查询回落 /
  默认描述不参与检索），`scope-meta.test.ts` 新增 1 例（`descriptionSource` 与
  `createdBy: system` 同口径）。全套 792 例 791 pass / 1 skipped。
## 0.58.1 — 完整更新内容弹窗：要点之间留间距、关闭后焦点回版本标题

- **要点间距**：原文一条要点常常折成好几行（续行），相邻两条要点之间没有空行时视觉上会连成一片。
  现在 `.ln.bullet` 上留 5px 上间距（首条除外），折行仍紧贴自己那一条。
- **焦点回填**：`×` / 点空白处 / `Esc` 关掉弹窗后，焦点回到刚才那个版本标题按钮，
  键盘用户不必从 `body` 重新 Tab 一遍。
- 回归守卫：`client-render.test.ts` 的 0.58.0 用例继续通过（83 例 0 失败），全套 775 例 774 pass / 1 skipped。
## 0.58.0 — 更新面板：点版本标题看此版本完整更新内容

- **新功能**：服务面板「更新」卡片里，当前选中版本的**标题整行可点**（右侧带一个「完整更新内容」
  小标签），点开弹出一个居中的弹窗，把该版本在 CHANGELOG 里的**整段原文**完整展示出来 ——
  包括卡片里只显示摘要的子项、小节标题（`###`）、折行续行与正文段落，不再被压成一行。
- **按需取原文**：`GET /changelog` 默认只回列表口径（`version` / `title` / `items`），
  `?full=1` 才带每个版本的 `body` 原文。原文两百多 KB，没必要每次打开面板都传一遍；
  第一次点开版本标题时才拉，拉到之后缓存住，切版本不再重复请求。
- **弹窗可读性**：原文按行分类渲染（要点 / 子项 / 续行 / 小节标题 / 段落），
  `**粗体**` 与 `` `代码` `` 各自渲染成 `strong` / `code`，认不出的标记原样保留。
  弹窗 `role="dialog"` + `aria-modal`，portal 到 `document.body`（与「记忆权限」浮窗同口径，
  不被输入框那层 sticky 容器压住）；`×` / 点空白处 / `Esc` 三种方式都能关。
- **降级不空窗**：原文取不到（旧包没带 CHANGELOG、请求失败）时，弹窗退回卡片里那几条要点，
  标题栏会提示「正在读取完整更新内容…」，绝不弹一个空白框。
- 回归守卫：`client-render.test.ts` 新增 1 例（标题可点、按需请求 `?full=1`、原文子项/小节/段落/
  行内标记渲染、三种关闭方式、无原文时退回 items、行分类与行内标记纯函数），
  `settings-api.test.ts` 新增 1 例（列表口径不带 `body`、`?full=1` 每个版本都带 `body`）。
  全套 775 例 774 pass / 1 skipped。
## 0.57.0 — 记录面板：修正自的完整 id 可复制 · 权限浮窗加宽并向左展开 · 列表分批渲染

- **修正自的 id 可复制**：卡片展开后，在自身 `id` 下面多一行「修正自」，把被它覆盖的旧记录
  **完整 36 位 id** 逐个列出（`supersedes` 为数组时一条修正多条也逐个列），点哪个就复制哪个，
  复制完只在那一行闪「已复制」。头行徽标仍然只给短前缀（列表要能扫读），一修多时显示
  `修正自 aaaaaaaa 等 3 条`。此前完整 id 只在头行 title 里、且被截断成 8 位，Agent 调
  `memory_get` / 撤销修正时拿不到。
- **记忆权限浮窗加宽 + 向右上展开改成向左上**：宽 340 → 420（`max-width:calc(100vw - 16px)`
  兜住窄屏），列表可视高度 220px/32vh → 260px/36vh，整体高度上限 520px/72vh → 560px/76vh。
  定位从「左边缘对齐按钮左边缘」改成「**右边缘对齐按钮右边缘**」——按钮挂在输入框右侧，
  旧写法整个面板往右长，一打开就顶到视口边缘被夹回来。宽度只在 `VISIBILITY_POP_WIDTH`
  一处定义，CSS 的 `width` 与定位计算同源（测试双向校验）。
- **记录列表分批渲染**：一次只挂 30 张卡，滚到距底部 320px 以内自动续下一批，尾巴还有
  「加载更多（还有 N 条）」按钮兜底（滚轮/键盘用户不一定触发到底）。数据仍是**一次取回**
  （统计与「记忆图」要全量），省的是 DOM 与渲染开销——几百上千条记忆打开面板不再卡首屏。
  换搜索词 / 作用域 / 修正筛选 / 归档开关 / 子标签页都回到第一批；从审计或审批浮层跳过来的
  记录会自动把窗口铺到它那一条。会话面板的「记录」页同样分批。
- 测试：`client-render.test.ts` 新增 3 例（完整 id 可复制且点哪条复制哪条、分批渲染的
  首屏批数与续批判据、浮窗宽度常量与右边缘对齐），全套 773 例 772 pass / 1 skipped。
## 0.56.0 — 设置侧栏「记忆系统」的图标不再消失（改成走官方 icon 槽位）

- **问题**：设置面板左侧那一列里，「记忆系统」那一行的图标是**空白**（不是齿轮、也不是年轮，
  而是 0×0 的空格子）。用户报的「设置里面的图标不显示」就是它。
- **根因**：0.2.3 宿主把 `settings.section.icon` 槽位渲染成
  `<span class="_navIcon"><span data-slot="settings.section.icon">…<svg/></span></span>`，
  而我们的 DOM 覆盖用 `[class*="_navIcon"]` 选中的是**外层那个 span**。旧代码把它当 svg 用：
  `setAttribute('viewBox', …)` + `replaceChildren(rect, path)` —— 宿主那颗 `<svg>` 被整个删掉，
  `<rect>` / `<path>` 裸挂在 span 下。脱离 `<svg>` 的图形不渲染，于是那一行只剩一块 0×0 的空格。
  实测（2026-12-06）：`getBoundingClientRect()` 宽高都是 0，`outerHTML` 里只剩裸 `rect`/`path`。
- **修复 1（正路）**：宿主早就声明了 `settings.section.icon`（list + `only: row.id`，注册 id 等于
  `settings.section` 的 id 即渲染在自己那一格，默认齿轮都不画）。现在 `apply()` 里直接注册
  `{ name: 'settings.section.icon', id: 'memory' }` 渲染同一只年轮线稿 —— 不再和宿主抢 DOM，
  也不再依赖任何 CSS Modules 类名。
- **修复 2（兜底）**：`paintNavIcon()` 先定位真正的 `<svg>`：入参自己是 svg 就用它，否则找它的
  第一个 svg 孩子，两者都没有才自己造一颗挂进去。旧宿主（没有该槽位、靠 DOM 覆盖）那条路仍然可用，
  而且失败形态变良性 —— 不会再把宿主的 svg 挖空。
- **记号统一**：`NavLineIcon` 渲染的 `<path>` 也带上 `data-dsh-memory-logo="1"`，两条渲染路径
  （React 槽位 / DOM 覆盖）用同一个记号判断「这已经是年轮线稿了」，observer 反复触发不会叠加图形。
- 测试：`client-render.test.ts` 新增 1 例 —— 「宿主给的是 span 时不能把它的 svg 挖掉」，
  覆盖三种入参（span 包 svg / 裸 svg / 只有 span 没有 svg）与幂等性。全套 770 例 769 pass / 1 skipped。

## 0.55.0 — 别名不能占真实作用域键（修「整个自定义域被静默劫持」）

- **问题**：作用域**别名**与**自定义作用域键**是两套命名空间，但 `canonicalScope()` 只按
  「先查别名、查不到才当裸键」解析。`ScopeNames.claim()` 又只查别名之间互撞，不查这个名字是不是
  已经是一个真实存在的自定义域。两者一起，等于允许一个项目作用域把同名的自定义域**整个吞掉**：
  该域的记录、授权、绑定、目录条目全部改指别名目标，而且**没有任何报错**。
- **实测（2026-12-05）**：`project:D:\DeepseekHarnessProjects\dsh-powerup` 认领别名 `dsh-plugin-dev`
  之后，同名自定义域 138 条（含 4 条 rule）在检索、注入、目录里全部不可达；`memory_scopes` 把两个域
  合成一条混合条目（显示名取别名、用途与条数取自定义域），项目的 28 条从目录里消失；8 个工作区的
  裸 `dsh-plugin-dev` 绑定改指项目域；4 个会话的授权因 `scopeGeneration` 从自定义域折成项目域而失效。
- **修复 1：`claim()` 拒绝占用真实作用域键**。新增 `ScopeNamesOptions.existingScopeKey`，由 provider
  注入「这个名字是否已是一个真实域」的判定（磁盘有记录 / 有元数据都算）。命中且不是自己时直接抛
  `SCOPE_NAME_TAKEN`，别名一个字节都不落盘 —— 宁可改名，也不让解析产生歧义。
- **修复 2：解析时真实键优先于别名**。`canonicalScope()` 与 `scopeKeyForName()` 在查到别名后，
  先确认这个裸串本身是不是一个真实作用域（只多一次无副作用的 `peek`），是则返回裸键。这让**已经写坏的
  历史数据**（0.55.0 之前落盘的同名别名）也能正确解析回自定义域，不必手工改文件。
  `global` / `project:` / `session:` 有前缀、构造上不可能与自定义名（禁止 `:`）撞车，不受影响。
- **面板表现**：修好后两个域各占一行，自定义域的「绑定」按钮正常可点；此前它不可点是因为
  `/visibility` 返回的目录里那条混合条目已经绑到项目域，前端把「已绑定」显示在自定义名那一行，
  而真正的自定义域根本没有出现在目录里。
- 测试：`scope-meta.test.ts` 新增 2 例 —— 「别名不能占用已有的自定义作用域键（且失败的 claim 不留痕迹）」
  「历史数据里别名与自定义键同名时真实作用域键优先」。全套 768 例 767 pass / 1 skipped。

## 0.54.0 — 复用本机 gh CLI 登录态，不再撞匿名限流

- **问题（issue #5 的延伸）**：匿名 GitHub API 额度是 **60 次/小时、按出口 IP 算**。挂梯子、公司网、校园网、CI 里
  这个额度几乎必然被同 IP 的其它进程吃掉，于是「第一次装向量后端」直接失败在「查询 llama.cpp 发行版」这一步 ——
  而 0.34.1 虽然支持了 `GITHUB_TOKEN` / `GH_TOKEN`，却要求用户为了装个向量后端专门去配一个环境变量。实际上
  **绝大多数开发机的 `gh` 早就登录过了**，这份登录态白白躺着没用。
- **复用 gh 登录态**：新增 `readGhCliToken()`，在环境变量都没有时读 gh 自己的 `hosts.yml` 里 `github.com` 段的
  `oauth_token`，额度从匿名 60 次/小时升到 5000 次/小时。**零依赖、零子进程**：不引 YAML 库、
  不 `exec` `gh`（省掉 PATH/超时/CLI 未装的分支），只 `readFileSync`；文件不存在、没权限、格式不认识一律返回
  `null` 并回落匿名，**绝不抛异常**，也不影响「默认不下载、导入零 I/O」的既有约束。
- **按 gh 自己的顺序找 hosts.yml**：`GH_CONFIG_DIR` → Windows `%AppData%\GitHub CLI\hosts.yml` → `~/.config/gh/hosts.yml`
  （`XDG_CONFIG_HOME` 可替换后者）。**Windows 必须单独认 `%AppData%`** —— gh 在 Windows 上用 Go 的
  `os.UserConfigDir`，从不读 `~/.config/gh`；只认 XDG 路径等于这个功能在本项目的主力平台（Windows）完全不生效。
  多个候选是「读到 token 才停」的回落链，任一位置读不到都不报错。
- **优先级明确**：显式 `InstallerOptions.token` > `GITHUB_TOKEN` / `GH_TOKEN` > gh 登录态 > 匿名。用户显式设的永远赢；
  传 `token: ''` 仍是「强制匿名」（测试与排障口径不变）。新增 `InstallerOptions.ghCliToken` 仅供测试注入。
- **可关闭**：配置 `retrieval.vector.autoInstall.useGhCliToken: false` 就不读 gh 登录态（面板/嵌入场景不想让插件碰凭据时用）。
- **额度来源可见**：安装进度第一行从「正在查询 llama.cpp 最新构建（linux-x64 cpu）」变成带上来源，例如
  「…，已复用本机 gh 登录态，5000 次/小时」/「…，未登录 GitHub，匿名 60 次/小时（按出口 IP 算）」。
  撞限流时用户第一眼就能判断「是不是根本没在用登录态」，而不用照着报错反复重试。**文案里永远不含 token 本身。**
- **只发给 api.github.com**：口径与 0.34.1 一致 —— 模型下载源（hf-mirror / ModelScope / huggingface）不收 token。
- 测试：`embed-install.test.ts` 新增 6 例 —— 「gh 登录态被复用且只发给 api.github.com」「优先级 显式 > 环境变量 > gh」
  「读取失败的各种形态返回 null（含不许把企业版 `ghe.*` 的 token 发给 api.github.com）」「复用后限流按已认证口径报、
  且 token 本体不出现在文案里」「候选路径顺序：`GH_CONFIG_DIR` → Windows `%AppData%` → `~/.config/gh`」
  「Windows 下真的能从 `%AppData%\GitHub CLI\hosts.yml` 读到登录态」。全套 766 例 765 pass / 1 skipped。

## 0.53.0 — contradicts 冲突关系 + 迁移工具 + list 解限

- **新功能：contradicts 冲突关系**。`memory_save` 新增 `contradicts: string[]`（冲突记忆的完整 id，跨作用域校验，任一找不到即拒绝不部分写入）；`memory_get` 新增 `contradicts=true` 反向查出"哪些记录把请求的记录标为冲突"，`fields` 可选 `contradicts` / `contradictedBy`；面板记录卡显示「冲突 / 有冲突」徽标。只做这一种关系，不做通用关系框架。
- **新功能：`memory_move`**。单条 / 批量迁移记忆本体到另一作用域（直接搬家，保留原 id / 正文 / 时间戳 / 关系，不产生 supersedes 新版本，向量维度匹配时一起搬）；源记录必须可读、目标必须可写，受限 id 计入 missing；一次最多 500 条。
- **`memory_list` 解除 limit 硬上限**：不再封顶 200，可传较大值一次枚举全部记录，便于 Agent 批量迁移。
- 回归守卫：`service.test.ts` 新增 contradicts 校验/反查与 moveRecords 用例，`tools.test.ts` 新增 contradicts 查询与 memory_move 用例，工具数量断言更新为 9。全套 759 例全通过（1 skipped）。

## 0.52.0 — 修正链可见 + 面板 ID 搜索 + 修正链查询

- **问题**：跨作用域修正的旧记录（如 global 的旧记忆被自定义作用域的新记忆修正）在面板与工具结果里都看不到「被谁修正」，仍被当成现行记录显示；面板搜索框粘 ID 搜不到；工具无法一次取出一条记忆的整条修正链。
- **修复：supersededBy 反查改为全作用域**。面板 `collectScope` / `wireHit` / `/update` 回显与工具层 `memory_search` / `memory_get` 统一走全作用域只读反查（`correctedByMap`），旧记录带 `supersededBy`、显示「已被修正」徽标、默认筛选隐藏；`memory_get` 新增 `supersededBy` 字段、`memory_search` 结果带 `supersededBy`。
- **新功能：面板 ID 搜索**。搜索框粘完整 UUID 或 8 位短 id 时按 id 前缀匹配（走 `/records` 而非语义检索），快速定位记忆。
- **新功能：修正链查询**。`memory_get` 新增 `chain=true`，沿 `supersedes`（向前）+ `supersededBy`（向后）双向展开、跨作用域，最多 50 条，链上记录同样过可见域。
- 回归守卫：`settings-api.test.ts` 新增跨作用域反查与 ID 搜索用例，`tools.test.ts` 新增 `supersededBy` 字段与 `chain=true` 用例。全套 751 例 750 pass / 1 skipped。

## 0.51.3 — 修复申请理由 / 申请说明 long text 不省略的问题

- **问题**：审批卡的「申请理由 / 申请说明」设了单行省略，但实测长文本没有截断成 `...`。根因是值容器同时带 `mem-approval-info-value` 与 `mem-approval-command` / `mem-approval-desc`，后者的 `flex:none` 定义在后面、优先级相同，盖掉了值容器的 `flex:1`，条目按内容宽度撑开，内层 `text-overflow:ellipsis` 永远不触发。
- **修复**：加双类选择器 `.mem-approval-info-value.mem-approval-command,.mem-approval-info-value.mem-approval-desc{flex:1;min-width:0}` 提高优先级，强制值可收缩；展开态 `white-space:pre-wrap` 显示全文的口径不变。
- 回归守卫：`client-render.test.ts` 的样式断言锁住双类选择器、`text-overflow:ellipsis` 与展开态规则。全套 745 例通过（changelog 解析用例另修）。

## 0.51.2 — 移除规则代码审批卡的冗长提示

- **移除**：规则代码（hook）审批卡不再显示「Agent 提交了一段脚本，批准后它会在 DSH 进程里运行……代码改动后会再次征求你的同意」那段描述；标题、代码正文、运行时机标签与允许/拒绝动作保持不变。
- **回归**：全套 745 例 744 pass / 1 skipped。

## 0.51.1 — 拒绝原因回注模型 + 授权按钮改为可读/可写

- **修复：拒绝原因没有告诉模型**。此前 `memory_scopes(request)` 被拒时，用户填的拒绝原因只进了 `approvals.jsonl` 审计，工具结果仍只回「用户拒绝」。现在原因沿 `VisibilityApprovalAnswer.reason` → `ScopeGrantRequestResult.reason` → 工具视图 `reason` 一路回传，`renderScopesResult` 在结果末尾输出「用户给出的拒绝原因：…」，模型能据此调整后续请求。
- **授权按钮改为可读 / 可写**：grant 审批每个作用域一行，行内两个按钮「可读」「可写」取代原来的「只读 / 可写」互斥单选。规则：选中可写自动带上可读（提交 read + write 两个 id）；取消可读一并取消可写（整组不选，允许按钮随之禁用）；取消可写退回只可读。可写按钮在可读未选时仍可点，点它会自动补上可读。
- 回归守卫：`scopes.test.ts` 新增拒绝原因渲染用例，`client-render.test.ts` 更新可读/可写依赖规则的勾选与提交断言。全套 745 例 744 pass / 1 skipped。

## 0.51.0 — 审批卡布局再优化：理由单行省略、授权按作用域单选、底部输入条

- **去掉冗余描述**：grant（作用域授权）审批卡不再显示「Agent 申请访问可见域外的作用域……子 Agent 会继承」那段提示。
- **申请信息单行可展开**：「申请理由」与「申请说明」默认各占一行、超长以 `...` 省略，点击标签或正文展开全文；「Agent 说明」标签改为「申请说明」。
- **授权选项按作用域分组**：grant 模式一个作用域一个选项行，不再按「读 / 写」拆成两条或多选；行内用「只读 / 可写」互斥单选，默认选 Agent 申请里的最高权限（可写包含只读），提交时只回传每个作用域当前选中的那个权限 id。
- **底部输入条**：拒绝原因输入框与「拒绝」按钮合并成底部一个输入条，输入框占满按钮区剩余宽度、无边框，只用 placeholder「拒绝原因（可选）」提示；折叠详情时输入条仍保持可用，不再有单独的标签 / 说明文本。
- 回归守卫：`client-render.test.ts` 更新 grant 单选提交、理由/说明展开、底部输入条与折叠可见性断言，新增单行省略用例。全套 744 例 743 pass / 1 skipped。

## 0.50.0 — 审批弹窗支持可选填写拒绝原因 + 内容布局重排

- **新功能：拒绝原因（可选）**。审批卡在「拒绝」按钮上方新增一个多行输入框（标注「可选」），用户可填写为什么拒绝；不填也能照常拒绝，折叠状态下不显示输入框以保持卡片简洁。填写的原因随审批答复回写：进入 `approvals.jsonl` 审计（与 Agent 写的 `description` 严格分列），并通过 `withheld.detail` / 写删错误 / 屏蔽与钩子审批文案告诉模型真实拒绝理由。
- **覆盖全部审批类型**：记忆读/写/删、作用域授权（grant）、屏蔽（block）、规则代码（hook）四种卡片共用这套输入与回传；只有最终按拒绝处理的请求才带原因，允许 / 超时 / 中止一律不带。原因统一做空白压缩与 500 字截断。
- **内容布局重排**：申请信息从原来挤在一行的「Agent 查询 / Agent 说明」改成「标签 + 值」的对齐网格——查询标签明确为「Agent 申请」，下方单独一行「Agent 说明」，与用户填写的「拒绝原因」在视觉与归属上彻底分开，不再混乱。
- 回归守卫：`visibility-api.test.ts` 新增拒绝原因进入答复与审计的用例，`client-render.test.ts` 新增输入框填写/提交与折叠隐藏用例，并更新既有布局断言。全套 743 例 742 pass / 1 skipped。

## 0.49.0 — 压缩注入上下文的默认提示词

- **问题**：`## 记忆系统` 常驻策略段把每个工具的参数细节都写进去（约 2900 字），摘要 / 召回 / 索引 / 规则 / 流程等每段表头又各自重复一遍「取正文 / 定位 / 屏蔽」的口径，每一轮系统上下文都在为同一套动作反复付 token。
- **压缩**：策略段压到约 850 字（−70%），只留必要口径——何时先搜记忆、范围外默认不弹审批与如何申请、裸名写法、`description` 要求、`memory_block` 降噪、查不到怎么办、有结论先查重再保存；各段表头只保留身份说明，不再重复完整指路。策略段与各表头仍可在面板逐条改，留空回退内置默认的机制不变。
- **必须保留的没有丢**：`memory_block` 仍列在工具清单，并保留「可逆、不删数据、unblock」口径；召回 / 摘要表头各自带降噪动作（段单独出现时也能自洽）；规则段表头保留「摘要 + memory_get」，以免历史规则段的增量去重解析失效；`supersedes` 的「必须显式带 scope / 36 位 id / 写权限 / 跨作用域」全部保留。
- 回归守卫：全套 741 例 740 pass / 1 skipped；`policy.test.ts` / `rules-delta.test.ts` / `prompts.test.ts` 的契约断言全部保留通过。

## 0.48.0 — 子代理记忆权限范围 + 统计面板垂直居中

- **新功能：子代理记忆权限范围**。创建 `subagent` / `subagent_fork` 时可传 `memory_scopes: [{scope, permissions}]` 限定子代理能用的记忆权限：默认继承父会话当前全部有效权限；只放行父已有权限的子集，超出部分在**创建时弹授权审批卡**，批准后父会话保留新权限、子会话按批准范围获得授权上限。子会话沿 `parentSession` 链继承时被上限收窄（按 scope + 权限逐条过滤），子会话自己申请的授权不受上限影响。
- **子代理反向申请授权**：子代理调用 `memory_scopes(request)` 申请范围外权限时走宿主 `send_message` 通道通知主代理；主代理用 `memory_scopes(request, {target_session})` 给子代理授权（父会话同步保留新权限），完成后消息回执到子代理。子代理权限上限写在 `<storeDir>/grants/<session>.cap.json`，无上限文件时沿用旧的「全部继承」语义，向后兼容。
- **UI**：记录面板统计框左侧统计项现在垂直居中（对齐右侧多行筛选统计）。
- 回归守卫：新增 `delegation-cap.test.ts` 5 条用例（旧语义继承 / cap 收窄 / 父保留新权限 / 子集拆分 / 子会话自有 grant 不受限）。全套 741 例 740 pass / 1 skipped。

## 0.47.0 — 轮末提醒可设为每轮固定或按最近工具调用判断

- **新功能**：面板「记忆 → 设置 → 轮末提醒」卡片新增两个设置（只在这张卡里）：
  - **触发方式**（`turnEnd.mode`）：`每轮固定提醒`（`always`，默认，旧行为）或 `按最近工具调用判断`（`smart`）。
  - **回看调用次数**（`turnEnd.checkLastCalls`）：smart 模式下检查上一轮末尾多少次工具调用，默认 **5** 次（可设 1–50）。
- **smart 口径**：轮末（`agent/turn-stopping`）检查上一轮末尾 `checkLastCalls` 次工具调用；若其中出现过 `memory_save`，说明结论已落盘，**跳过本次提醒**（下一轮开头不再追加那句「有结论就记一条」）。没有 `memory_save` 或它在回看窗口之外时照常提醒。工具调用跟踪放在自动召回闸门前，自动召回关闭时也能正确判断。
- **兼容性**：老 `settings.json` 没有新字段时按 `always` + 5 次处理；`mode` 非 `smart` 一律回 `always`，`checkLastCalls` 越界夹紧 / 脏数据回退 5。`always` 模式行为与旧版完全一致。
- 回归守卫：`inject-settings.test.ts` 新增默认/夹紧/脏数据用例，`apply-audit.test.ts` 新增 4 条端到端用例（末尾含 save 跳过 / save 在窗口外仍提醒 / 无 save 仍提醒 / always 模式照常提醒）。全套 736 例 735 pass / 1 skipped。

## 0.46.0 — 审批卡按申请权限勾选 + 权限列表不列已归档作用域

- **审批卡**：`memory_scopes(action="request")` 的权限审批卡不再一律只勾只读，改为默认按 Agent 在 `permissions` 里申请的权限勾选——申请读就只勾读，申请写就只勾写，申请读写就两个都勾；用户仍可自行调整后批准。全选时按钮回到「允许授权（本会话）」老口径，不带 `allowedIds`。
- **记忆权限浮窗**：输入框「记忆权限」的作用域列表不再列已归档作用域。`scopeStats` 的 `archived` 标记是权威口径，归档期间读写与申请本就全部冻结、恢复后自动复原，列出来只会让人去勾一个无效的开关。
- 提示词 / 文档同步：`memory_scopes` 的注入提示词与 README 里「审批卡默认只勾只读」的旧口径改为新行为，并注明已归档作用域不可申请。
- 回归守卫：`client-render.test.ts` 新增两条 grant 审批卡用例（申请读写都勾 / 只申请写只勾写），`visibility-api.test.ts` 新增一条归档作用域过滤用例。相关 90 例 0 失败。

## 0.45.0 — 每条注入通道的提示词都能在设置里改

- **新功能**：面板「记忆 → 设置」里，所有会往上下文注入文本的通道，现在都带一个**可编辑的提示词文本框**（多行、等宽、输入即保存），不再只有开关和数字：
  - 每轮召回 → `注入提示词`（召回块表头）；
  - 印象形态 → `注入提示词`（印象形态表头，与长文形态分开）；
  - 会话摘要 → `摘要提示词` / `索引提示词` / `索引结尾提示词`（正文表头、被截断记录的标签索引表头与结尾指路）；
  - 记忆使用策略 → `策略提示词`（整段「## 记忆系统」可改写）；
  - 硬性规则 → `规则提示词` / `变更提醒提示词`（常驻段表头、旧会话增量块表头）；
  - 流程索引 → `索引提示词`；
  - 轮末提醒 → `提醒提示词`。
- **留空即恢复默认**：设置里存空串 / 纯空白 / 非字符串时，一律回退内置默认文案。老 `settings.json`、脏数据、手滑清空都不会让某条通道静默失效。
- **默认文案集中一处**：所有内置提示词搬到 `memory-local/src/inject-prompts.ts`（与设置同侧），`policy.ts` / `rules.ts` / `digest.ts` / `procedures.ts` / `inject.ts` 改为从设置取生效文本，token 预算也按生效表头计算。
- **审计记生效文本**：`nudge` / `policy` 通道的 `textChars` 与 `textHash` 现在记**实际注入的那份**，而不是内置常量——否则改了提示词后审计与实际内容不符。
- **修一个改表头会踩的坑**：规则段表头同时用于**解析模型历史**（`seenRuleLines` 的增量去重）。表头变成可改后，历史里的段是用旧表头渲染的，用当前表头解析会抽不到 → 整批规则被误判成"没见过"而重复提醒。现在解析时把当前生效表头与内置默认一起当候选（`extractSectionByAny`）。
- 回归守卫：新增 `prompts.test.ts`（逐通道默认/自定义/留空回退 + 默认值一致性）、`inject-settings.test.ts` 两组用例（默认非空、脏数据回退、落盘与 merge）、`apply-audit.test.ts` 四条端到端用例（轮末提醒、策略段、召回/印象表头真的进了上下文且审计哈希一致）、`rules-delta.test.ts` 三条表头兼容用例、`settings-api.test.ts` 两条 API 用例、`client-render.test.ts` 一条设置页用例（10 个提示词文本框 + 输入即保存）。全套 729 例 0 失败。

## 0.44.0 — 记录页统计右侧新增「当前筛选展示统计」框

- **新功能**：记录页所有统计数据的右边，加入一个圆角矩形框，分左右两部分——左边是既有统计（条记忆 / 个作用域 / 待嵌入向量），右边是**当前筛选的展示统计**，数据与列表所见一致：
  - 数据条数（当前展示记录数，已按作用域 / 搜索 / 「是否被修正」筛选）；
  - 每种分类的数据条数（只列条数大于 0 的类型，中文名：事实 / 决策 / 偏好 / 流程 / 笔记 / 规则 / 状态；未知 kind 如实显示）；
  - 被修正隐藏条数（带 `supersededBy` 但未进入当前展示列表的记录数）；
  - 待嵌入向量数（当前展示记录里 `embedded=false` 的条数，向量未启用时不显示）。
- 窄屏（≤620px）下两部分改为上下堆叠，右半部分的左边框换成上边框，避免挤压。
- 回归守卫：`client-render.test.ts` 新增用例断言外层 `stats-panel` 圆角框、右侧 `filtered-stats` 的四项数字与「0 条类型不显示」。全套 710 例 0 失败。

## 0.43.0 — memory_list 支持按日期筛选（since / until / timeField）

- **新功能**：`memory_list` 新增 `since` / `until` / `timeField` 三个参数，按时间窗口筛选记忆，不再只能取"最近 N 条"。
  - `since` / `until` 接受 ISO 8601 日期、日期时间或毫秒时间戳，均为**闭区间**（含边界）。纯 `YYYY-MM-DD` 按**本地时区**解释：`since` = 当天 00:00:00.000，`until` = 当天 23:59:59.999（整天都算进来，不再有 `new Date('YYYY-MM-DD')` 被当 UTC 午夜的坑）。
  - `timeField` = `updatedAt`（默认，与列表排序 / 上下文去重版本一致）或 `createdAt`。
  - 时间筛选在 provider 的 `list()` 里**先于 `slice` 应用**，工具层再兜一层过滤（兼容老 provider），翻页时拿到的是筛选后的正确窗口，而不是全量头部。
  - 非法日期 / 时间戳立即报 `INVALID_TIME_FILTER`、`timeField` 非法报 `INVALID_TIME_FIELD`，不静默返回空列表。
- **为什么顺带解决"翻页只见同一批 ID"**：`memory_list` 没有 offset 游标，重复调用总取同一批 top-N，叠加上上下文去重后正文被清空、只剩裸 ID。按日期切片后每批是不同的记录，`(id, updatedAt)` 未被标记过，正文正常返回。
- 回归守卫：新增 `time-filter.test.ts`（纯日期本地边界 / 闭区间 / createdAt 回退 / 非法值）与 4 条 `tools.test.ts` 用例（窗口过滤、timeField、参数透传、非法值报错）。全套 709 例 0 失败。

## 0.42.3 — 修复下拉列表滚动时悬停摘要卡片往下掉

- **问题**：0.42.2 里摘要卡片的垂直位置锚在「行号 × 行高」这个绝对偏移上。列表滚动后，光标下的行在屏幕上没动，但它的行号变大，`margin-top` 跟着变大，卡片就越掉越远。
- **修复**：给下拉列表加 `onScroll` 记录 `scrollTop`，卡片的 `margin-top` 改为 `calc(行号×29px + 4px − scrollTop)`。几何含义是：行的屏幕位置 = 内容里的绝对位置 − 滚动量，减掉滚动量后卡片始终贴住光标下的那一行，滚动多少补多少。
- 回归守卫：`client-render.test.ts` 断言初始 `--ver-scroll: 0px`，触发 `onScroll(58)` 后变为 `58px`，73 例 0 失败。

## 0.42.2 — 悬停摘要卡片移到下拉列表外侧

- **修复**：0.42.1 里悬停摘要被嵌在下拉列表的行内部，导致列表被撑宽、摘要跟着行挤在一起。现在把摘要卡片移到**下拉列表外面**——列表与卡片同处一个横向容器、卡片浮在列表右侧，用 CSS 变量按下标把卡片垂直对齐到悬停的那一行，视觉上仍与版本号同行，但两者是兄弟节点、互不挤压。
- 列表行锁 29px 行高、卡片 `margin-top: calc(行号 × 29px + 4px)` 对齐；卡片与列表各有独立阴影与边框。
- 回归守卫：`client-render.test.ts` 断言卡片与 `.ver-list` 同为 `.ver-pop` 子节点（不是列表行的子节点），并按悬停行号设置对齐样式，73 例 0 失败。

## 0.42.1 — 更新卡片改为版本下拉选择，悬停版本号在右侧同行显示一行更新摘要

- **版本下拉**：更新卡片不再堆叠「展开历史版本」按钮，改成一个自绘下拉框列出全部版本，点选哪个就在下方展示哪个版本的更新内容 / 修复 / 完成事项，默认选中最新版。下拉沿用面板统一口径（点外面 / Esc 收起）。
- **悬停摘要卡片**：鼠标悬停下拉里的版本号时，右边同行出现一张卡片显示该版本的一行更新摘要（取第一条要点正文，多条补「等 N 项」），不用点进去就能快速扫一遍各版本大致改了什么。
- 回归守卫：`client-render.test.ts` 把更新卡片用例改写为下拉切换 + 悬停摘要 + 摘要纯函数断言，73 例 0 失败。

## 0.42.0 — 可改整理记忆提示词、修会话作用域显示、新增更新卡片、「修正自」标注自适应

- **设置：可修改「整理记忆」提示词**：面板「设置」页新增「整理记忆」卡片，`organize.prompt` 为可编辑的多行文本（输入即保存）。工作区三点菜单「整理记忆」发出的开场提示词改从该设置读取，留空回退内置默认；工作区名/路径仍在发送时自动附在末尾。服务端 `normalizeInjectSettings` 认这个新字段，脏数据/空串回退默认。
- **修复：记录面板「会话作用域」键的显示**：有会话标题时从 `session:修层级(1a2b3c4d)` 改为 **`session:1a2b3c4d(修层级)`** —— 会话名称显示在括号内，短 id 退居最前面当定位符（可复制、能区分同名会话），不再是名称本身。无标题时仍回退 `session:session-1a2b3c4d`。
- **新功能：服务面板「维护卡片」下方新增「更新卡片」**：服务端新增 `GET /changelog`，读随包发布的 `CHANGELOG.md` 解析成 `{version, releases:[{version,title,items:[{kind,title,detail}]}]}`（条目按关键词分「新增 / 修复 / 完成」）；读不到就降级为空、客户端隐藏卡片，不影响面板其余部分。更新卡片默认展开最新版、可展开历史，让用户一眼看清最新版包含什么。独立端点只在打开面板时拉一次，不进每轮轮询的 `/status`。
- **「修正自...」标注**：最大宽度改为 `min(220px, var(--dsh-chat-content-width,752px), 100%)`，随界面最大宽度自动调整、不再在窄屏溢出；不再在悬停提示里展示 `supersedes` 的完整 ID（完整 ID 只供 Agent 调工具用），面板只给短前缀。
- 回归守卫：`client-render.test.ts` 加更新卡片渲染、可配置提示词、设置组类型用例；`settings-api.test.ts` 加 `/changelog` 解析与默认提示词用例；`scope-api.test.ts` 断言新标签格式。全套测试 0 失败。

## 0.41.2 — 整理记忆菜单加图标并移到「在文件夹中显示」下面、分隔线上方

- **加图标**：工作区三点菜单的「整理记忆」此前没有图标。现在在宿主 keyed 槽 `contextMenu.icon` 注册一枚 `dsh-memory.organize` 图标（复用侧栏年轮螺旋，`currentColor` 跟随主题、无新依赖），菜单项的 `icon: { key: 'dsh-memory.organize' }` 指向它。
- **调位置**：`order` 从 400 改成 **250**。宿主工作区菜单内置顺序是重命名(100) →「在文件夹中显示」(200, open-in-app) → 删除(300，`separatorBefore` 即分隔线)；250 正好落在「在文件夹中显示」下面、删除的分隔线上面。
- 回归守卫：`client-render.test.ts` 断言 order=250、`icon.key` 与图标槽注册一致。

## 0.41.1 — 修复 0.41.0 全部 UI 消失：client 的 `exports.inject` 误用包名

- **问题**：0.41.0 为了「整理记忆」菜单，把 client 模块导出的 `inject`（cordis 的**服务名**依赖，决定 `apply()` 何时执行）从 `['slots']` 改成五个条目，其中四个是 npm **包名**（`@deepseek-ai/dsh-client-ui-context-menu` 等）。cordis 里没有任何插件以包名注册服务，所以它一直等不到这几个「服务」，整份 client 的 `apply()` 永不执行——而记忆面板、会话「记忆」视图、工作区「整理记忆」菜单全都在同一个 `apply()` 里注册，于是**三处 UI 一起消失**。Agent 侧记忆工具在服务端，不受影响，所以表现为「工具还在、面板全没了」。
- **修复**：`exports.inject` 改回 `['slots']`（与 dsh-notepad / dsh-powerup / dsh-visual-browser 等一切正常插件一致）。`contextMenus` / `uiWorkspace` / `sessions` / `workspaces` 都是软依赖，`apply()` 里已分别用 `ctx.inject(['contextMenus'], …)` 与 `ctx.get(...)` 兜底，缺谁就少对应入口，不影响其余面板。包名依赖只保留在 `package.json` 的 `dsh.client.inject`——那是客户端**模块到达图**(编译/装配期)，与 cordis 服务注入是两回事。
- 回归守卫：`client-render.test.ts` 把 inject 断言改回 `['slots']`，防止再把包名塞进 cordis 依赖。

## 0.41.0 — 工作区「整理记忆」：三点菜单一键在新会话里整理该工作区的记忆，`supersedes` 支持一修多

- **工作区三点菜单新增「整理记忆」**：左侧工作区树每个工作区的「…」菜单里多一项（注册在宿主 `contextMenus` 的 `workspace` 目标，`order:400`，落在重命名 / 打开方式 / 删除之后）。点一下就在该工作区**新建一个会话并自动发出开场提示词**，不用自己开新会话再复制粘贴。实现照搬 dsh-notepad 的生产路径：`sessions.create({workspaceId})`（`workspaceId` 来自菜单目标；缺失时按 cwd 匹配 workspace 快照，再退回 `{cwd}`）→ `uiWorkspace.openSession(id)` → 轮询 `sessions.binding(id).session.prompt` → `session.prompt([{type:'text',text}],'queue')`（带 `beginSubmission` 乐观回显）。create 只登记占位符、live session 要等打开后才绑定，所以轮询不能省。宿主缺 `contextMenus` / `sessions` / `uiWorkspace` 时只少这个菜单，不影响面板其余部分。
- **开场提示词的口径**：提示 Agent ①扫描本工作区相关记忆（排除 `kind=rule`）；②先出**整体情况报告**（多少条、哪些主题、哪些过时 / 重复 / 高度重合），**不逐条列出来让用户逐条确认**；③等用户回复确认后才动手——同主题多条用 `memory_save` 的 `supersedes` **数组**一次指向所有旧 id（一条修正多条，旧版本退出检索、历史仍可 `memory_get`）；④只有高度重合才 `memory_forget` 删除，拿不准的一律合并。这是「先报告、人工确认」而非「逐条审批」，也符合项目既有的「降噪不是清理」口径。
- **`supersedes` 一修多（本次配套）**：`memory_save` 的 `supersedes` 接受单个完整 id 或 id 数组；数组时先把每个 id 跨作用域校验存在（任一不存在即 `SUPERSEDES_UNKNOWN`，不部分写入），落盘后所有旧 id 都进 `supersededIds()`，检索 / 摘要 / 规则 / 自动召回一起退役。仍强制显式 `scope`，读写权限判定不变。
- 回归守卫：`client-render.test.ts` 加 4 例（提示词口径、workspaceId/cwd 解析、create→open→prompt 全链路、apply 通过 `ctx.inject` 注册菜单）；provider / 工具层的一修多用例见对应测试。全套测试 0 失败。

## 0.40.0 — 规则代码也管工具结果：`memory_search` / `memory_list` / `memory_get` 返回前改写，加统计清零与逐次调用审计

- **同一段 `before-inject` 代码现在也管工具结果**：此前「注入摘要只取概括句」只改写三条注入通道，`memory_search` 返回的摘要、`memory_list` 返回的正文、`memory_get` 要的 `summary` 字段仍是原文——模型在工具结果里照样读到整段正文。0.40.0 起 `before-inject` 覆盖**第四条通道**：工具结果返回前先过一遍已批准的脚本。**复用同一个时机、同一段代码、同一次批准**，不新增 phase，不需要为工具结果再批一次。
  - `memory_search` → 改写 `summary`；`memory_list` → 改写 `content`；`memory_get` → 只在 `fields` 里要了 `summary` 时改写。
  - **`memory_get` 的 `content` 永不改写**：那是"读原文"的出口，改了就读不到真东西。
  - 新增 `ctx.target`（`'summary'` / `'content'`），`ctx.tool` 取值扩到 `memory_search` / `memory_list` / `memory_get`，脚本可按通道分支。
  - 改写顺序在**上下文去重之前**（去重会清空摘要，清空后没有可改写的文本）；`drop: true` 在工具结果里是"整条不出现"，不是空记录。
  - 失败策略不变：脚本崩溃 / 超时 / provider 不支持 → 原样返回原文，**工具调用绝不因钩子失败**；永远改返回副本，不碰存储里的 `MemoryRecord`。
- **统计清零**：`memory_hooks({action:'reset-stats', id})` 清零 `runCount` / `errorCount` / `rejectCount` 与最近结局（`lastOutcome` / `lastMessage` / `lastRunAt`），返回被清掉的次数。代码、批准指纹、`id`、`createdAt` 全不变，脚本照常运行。面板卡片加「清零统计」按钮（有计数时才出现）。
- **逐次调用审计（新）**：`memory_hooks({action:'audit'})` 返回最近的真实运行记录，每条带 `hookId` / `hookName` / `phase` / `tool` / `target` / `recordId` / `ok` / `crashed` / `rewritten` / `dropped` / `durationMs` / `at`，最新在前，可按 `hookId` / `tool` / `rewritten` / `limit` 过滤。面板「规则代码」页顶部加「最近调用」折叠区。审计是**内存环**（最多 500 条，进程重启即清空）——落盘会让 `hooks.json` 在每次注入时被写，代价远大于收益；只记真实运行，`run` 试跑不入环、不记统计。
  - 说明：0.40.0 之前**没有**逐次审计，只有 `runCount` / `errorCount` / `rejectCount` 三个累计计数——累计值回答不了"刚才那次是谁触发、改写了没有"。
- 回归守卫：`hooks.test.ts` 加工具结果通道 6 例（改写 / `ctx.target` / drop / 未批准 / 崩溃放行 / 入参不被改）与统计清零、审计过滤共 10 例；新增 `tool-result-hooks.test.ts` 8 例（三个工具各自改哪个字段、`content` 不被改、老 provider 降级、钩子抛错不拖垮工具、不碰存储对象、会话 id 透传）；`hooks-tool.test.ts` 加 reset-stats / audit 4 例；`tools.test.ts` 加两条新 action 的渲染 3 例；`service-delegation.test.ts` 的转发名单补三个新方法。全套 63 个测试文件 **687 例 0 失败**。
- 文档：随包技能 `memory-hook-scripts` 写明四条通道、`ctx.target` 对照表、统计清零与审计用法，`references/examples.md` 新增「注入摘要只取概括句（同时管工具结果）」「工具结果里过滤条目」两例。

## 0.39.0 — 记忆图：新增 3D 星图，与 2D 星图并存

- **新增 3D 星图（Three.js）**：面板「记忆图」页签下现有三种视图——**记忆图**（原记忆树）/ **2D 星图** / **3D 星图**。2D 星图**保留原样**，3D 是纯增量；`buildMemoryGraph()` 的确定性布局逻辑一字未改，3D 坐标由它派生（`buildMemoryGraph3D()` 是纯函数，无随机量，同样输入必得同样输出）。
- **统一业务数据层**：`graph-layout.js` 持有布局算法与 `GRAPH_VIEW` 集中配置（缩放上下限 `0.08`–`5`、相机参数、手势灵敏度都在这里，不再散落在 `client.js`）；`graph-2d.js` / `graph-3d.js` 只负责各自渲染，互不知道对方存在。切换视图**不重新取数**、不丢搜索/筛选/选中、不重新随机布局、也不会让两个渲染器同时活着（非活动方 `pause()`）。
- **真实 3D 场景**：作用域轨道用 `TorusGeometry`（真厚度、有透视、会遮挡，旋转改 `quaternion` 不改 position，中心是作用域局部原点）；中心球 `SphereGeometry`；记忆星按种类着色，单作用域星数 ≥ 24 自动走 `InstancedMesh`；连线用 `BufferGeometry` 原地更新顶点，不每帧重建；标签是 HTML 覆盖层，随相机投影实时定位。光照 `AmbientLight` + 方向光 + `MeshStandardMaterial`，保持深空观感。
- **手势**（按规格书 §八）：左键拖空白=平移、`Space`+左键拖=整体旋转视角、拖作用域中心球=移动该星系、拖轨道环=只转该星系、拖记忆星=移动该节点、`Ctrl`+滚轮=缩放、双击星=聚焦、单击星=选中并开详情抽屉。轨道环另加了不可见的**拾取代理**（视觉上保持细，射线有足够粗的目标），否则细环几乎点不中。
- **2D 星图改进**：支持指针拖动平移、`Ctrl`+滚轮**以鼠标为锚点**缩放（锚点不漂）、`Fit` 同时算缩放与 `panX/panY`，且用户手动调过视角后重渲染不再自动 Fit 覆盖。
- **布局持久化**：`localStorage` 键 `dsh-memory:graph-layout`，结构 `{version, scopes, records, views}`，以稳定 ID 为键；坏数据静默回退不炸面板；「恢复默认」只清用户覆盖层再按确定性默认重算。三种视图的视角状态互相隔离。
- **降级**：无 WebGL 时明确报告不可用并自动退回 2D 星图，不留白屏。Three.js 走 `require.async('./client.three.js')` **懒加载**，只有第一次进 3D 才拉这 2.5 MB，绝不进入记忆树/2D 路径。
- **构建**：新增 `tools/vendor-three.mjs`（ESM → classic script chunk，保留 MIT 许可头）与 `tools/assemble-client.mjs`（把 `lib/*.js` 按标记装配回单文件 `client.js`）。`client.three.js` 是独立 chunk，满足宿主"每个包只有一个同步入口"的约束。Three.js 为 vendor 依赖（r187，MIT），未新增 npm 依赖、未引入 React Three Fiber 或额外状态库。
- 回归守卫：`client-render.test.ts` 从 67 例增到 69 例（2D 锚点缩放与上下限、Fit 不覆盖手动视角、3D 布局确定性、持久化坏数据容错、无 WebGL 降级）。全套 62 个测试文件 **664 例 0 失败**。

## 0.38.0 — 规则代码卡片重做：批准即开关、折叠、筛选、真实试跑输出

- **批准成为唯一开关，移除启用/停用**：provider 新增 `revokeHookApproval()`（清 `approvedHash`，代码保留、变回待批准），面板 API 加 `action:'revoke-approval'`，`memory_hooks` 加同名 action（`enable`/`disable` 降级为旧别名）。`HookStore.forRun` 不再看 `enabled`；老数据里 `enabled:false` 一次性迁成"未批准"（清指纹），不会突然开始运行。未批准不运行、批准后运行。
- **试跑结果按运行时机分开展示**：保存前校验显示"允许保存 / 拒绝保存"、保存后观察显示"观察 / 附注"、注入前解析显示"改写后正文 / 整条丢弃"；并新增 `HookOutcome.raw` 回显脚本**真实返回值**（连同 `log()` 输出），不再只给规范化结论。
- **面板规则代码卡片**：批准 / 撤销批准按钮替代启用停用；卡片**默认折叠**（点标题或箭头展开）；顶部按**时机 / 生效作用域 / 是否批准**筛选；试跑输出可点「×」手动关闭。试验新输出再次点试跑会重新打开。
- 回归守卫：`hooks.test.ts` 加撤销批准与 raw 两例，`hooks-tool.test.ts` 加 revoke 用例，`tools.test.ts` 加分时机渲染用例，`bundled-skills.test.ts` 静态守卫面板卡片四项交互。全套 62 个测试文件 0 失败，`client.js` 通过 node --check。

## 0.37.0 — 钩子可读设置数据 + memory_list 完整时间戳 + 去掉冗余 key

- **钩子沙箱可读设置（ctx.settings）**：`HookRunInput` 新增可选 `settings`（只读快照：`digestChars` / `impressionChars` / `recallChars`），经 `runHookCode` 序列化进沙箱 `ctx.settings`；`parseForInject` 从实时 `injectSettings()` 取值（摘要 160 字、印象字数面板可改、召回 300 字）传入，`memory_hooks run` 试跑也带默认快照。before-inject 规则代码从此能按"当前摘要字数限制"截断，不写死数字。
- **新增规则代码**：挂了一条 `before-inject` 钩子「注入摘要只取概括句」——注入摘要时只保留记忆里第一个全角冒号「：」前的内容，没有冒号就用全文，超长按 `ctx.settings` 里的摘要字数上限截断。已试跑验证。
- **memory_list fields=full_time**：`fields` 参数新增 `full_time`，传了就给每条记录 `fullTime:{createdAt,updatedAt,expiresAt?}`（ISO 8601 精确到秒，无毫秒），渲染文案同步显示「创建/更新/过期」。不传则不带时间字段，保持旧行为。
- **去掉 save 提示里冗余的作用域 key**：`memory_save` 结果文案此前既在头部 `@ <scope>`、又追加一行「保存到的目标作用域 key：」说同一件事；现在只在头部 `@ <原始 key>` 出现一次，开头格式不变（`memorySaveResultIds` 按 UUID 抽取不受影响）。
- 回归守卫：`hooks.test.ts` 加 ctx.settings 透传与跟随实时设置两例，`tools.test.ts` 加 full_time 数据与渲染一例，`apply-registration.test.ts` 守卫 key 不再重复。全套 62 个测试文件 0 失败。

## 0.36.1 — 删除钩子加二次确认

- **问题**：用户误点面板「删除」把「记忆内容规范（概括句：正文）」校验钩子删掉了——`memory_hooks delete` 与面板删除都是硬删除（`hooks.json` 直接 filter 后原子覆盖，没有回收站、没有 .bak），一次点击/一次调用代码就没了，且没有任何确认。
- **工具层**：`memory_hooks({action:'delete'})` 改成两步——第一次不带 `confirm` 只返回 `requiresConfirmation:true` + 待删预览（`removed:0`，钩子仍在），模型要把目标钩子的 `name` 或完整 `id` 回填到 `confirm` 再调一次才真删；`confirm` 写错或省略只会再拿一次预览，不会误删别的钩子。工具 description 与返回 `note` 都写明"不可逆、没有回收站"。
- **面板**：删除按钮加 `window.confirm()`，弹窗点名钩子名、说明不可逆，并提示"只是想让它停下请改用停用"。
- **文档**：随包技能 `memory-hook-scripts` 补「删除钩子要二次确认」一节；`bundled-skills.test.ts` 与 `hooks-tool.test.ts` 加守卫。全套 62 个测试文件 0 失败。
- **附注**：本次被删的钩子已从会话日志里找回（多帧 zstd 要先用 zstd.exe 全解，Node 内置 zstd 只解首帧），已重新挂回并试跑验证；恢复后是新 id、需用户重新批准一次才生效。

## 0.36.0 — supersedes 支持跨作用域修正，且必须显式带 scope

- **跨作用域修正**：此前 `memory_save.supersedes` 的旧记录按 id 精确查找时**只查新记录写入的那一个 scope**，旧记录在别的作用域一律报 `SUPERSEDES_UNKNOWN`（且文案与"id 不存在"完全一样）。现在改成跨全部作用域按完整 id 查找（`findById`）：新记录可以落在任意作用域去修正另一作用域里的旧记录（project / global / session / 自定义均可）。配套把"已修正/退役"标记也改成全局收集 —— `search` / `listSync` / 自动召回的 `excludedIds` 不再只看当前搜索的 scopes，否则 global 里的修正版挡不住 project 里的旧记录。
- **必须显式带 scope**：带 `supersedes` 时省略 `scope`（依赖默认作用域）一律拒绝（`SUPERSEDES_SCOPE_REQUIRED`），不静默落到默认作用域造成"修错地方"；`supersedes` / `scope` 两个参数的说明与常驻策略段都写清这条口径。
- **写权限硬门槛**：带 `supersedes` 时当前会话必须对目标作用域**已有写权限**，不足直接拒绝（`SUPERSEDES_SCOPE_NOT_WRITABLE`），不走范围外审批 —— 旧实现会把 `SCOPE_NOT_IN_RANGE` 误报成 `VISIBILITY_ABSOLUTE`。
- **返回提示统一带目标作用域 key**：所有 `memory_save` 的返回文案新增一行「保存到的目标作用域 key：<scope>」；`supersedes` 场景再补一条修正关系（含旧记录所在作用域）。返回值同时新增 `supersedes:{id,scope?}` 字段，文案仍以「已保存记忆 <uuid> @ <scope>」开头，`memorySaveResultIds` 按 UUID 抽取不受影响。
- 回归守卫：`service.test.ts` 加跨作用域修正与全局退役用例，`access.test.ts` 加缺 scope / 无写权限 / 返回值三个用例，`tools.test.ts` 与 `policy.test.ts` 锁住参数说明与常驻策略段，`apply-registration.test.ts` 静态锁住返回提示。全套 62 个测试文件在受限沙箱内逐文件跑通（0 失败）。

## 0.35.4 — 通用钩子 + 自动召回也走 before-inject

- **钩子不再必须挂到记忆上**：`memory_hooks` 的 `action:"save"` 新增可选 `ruleId` —— 不传就是**通用钩子**（不挂任何记忆，靠 `scopes` / `kinds` / `phase` 与脚本里的 `ctx` 决定何时自动执行；`scopes:[]`+`kinds:[]` 即对所有记忆生效）。传了则关联到规则记忆（报错带 id、可 memory_get 取全文）。更新时省略 = 保留旧关联。此前创建入口只有 `memory_save.hookCode`（强制关联一条规则），无法建通用钩子。
- **before-inject 覆盖自动召回**：此前只有规则段、摘要两条注入通道接了注入前解析，每轮按用户问题触发的自动召回没过钩子（三条通道里的漏网之鱼）。现在召回命中在渲染前过 `before-inject`：可返回 `{content}` 改写、 `{drop:true}` 丢弃（被丢的记录以 `reason:'hook'` 计入审计 omitted，不再凭空消失）。会话 id 由 injector 传给 transform；解析失败 = 没解析，记录原样进上下文，钩子坏掉不会吞掉记忆。
- **技能与文档同步**：`memory-hook-scripts` 补充"钩子一定要挂到记忆上吗"（两种创建方式）与三条注入通道说明。
- 回归守卫：`inject.test.ts` 加两条（transform 改写/丢弃 + 会话 id 传递、transform 抛错时原样注入），`hooks-tool.test.ts` 加两条（不传 ruleId 建通用钩子、显式 ruleId 关联）。全套 645 tests / 644 pass / 1 skipped。

## 0.35.3 — 钩子否决保存时自动带上关联规则 ID

- **问题**：钩子拒绝一条记忆写入时，报错只说「钩子『记忆内容规范（概括句：正文）』判定不符合要求」，模型看不到这条校验代码挂在**哪条规则记忆**上 —— 脚本的 `message` 往往只讲"缺什么"，模型想按规则全文改对却无从取起。
- **修法**：`HookOutcome.hook` 带上 `ruleId`（钩子创建时由 `memory_save.hookCode` 关联的规则记忆 id）；`before-save` 否决时报错自动追加一行「关联规则记忆：<完整 id>（用 memory_get("<8位短 id>") 取全文，按规则改好后重试）」。`memory_hooks run` 的判定说明、试跑 outcome 也带上同一个 ruleId。没有关联规则的手动钩子不会凭空造出这一行。
- 回归守卫：`hooks.test.ts` 加两条（报错带 ruleId + memory_get 提示 / 裸钩子不伪造 ruleId，试跑 outcome 带 ruleId），`bundled-skills.test.ts` 加一条静态守卫。全套 641 tests / 640 pass / 1 skipped。

## 0.35.2 — 修复「未批准的新脚本无法试跑」：试跑改按 id 精确执行

- **问题（再次实机验证发现）**：技能 `memory-hook-scripts` 的上手流程第一步就是「先 `memory_hooks run` 试跑样例，再上线」。但 0.35.0/0.35.1 的 `run` 走的是 `runHooks(phase, ...)`，而 `runHooks` 会在 `HookStore.forRun()` 里过滤掉**未批准**的钩子（审批门禁放在存储层是对的），于是刚保存、还没批准的新脚本试跑时永远报「脚本没有命中这次输入（作用域/类型过滤把它排除了）」—— 实际上是审批门禁挡的，报错还说错了原因。流程直接走不通。
- **修法**：新增 `runHookTrial(id, input)` —— 按 id 精确跑**指定的那一条**，绕过审批门禁，且不记统计（试跑不是真实运行）。它不写记忆、不改数据，只是把脚本跑一遍拿返回值，所以绕过门禁是安全的；真实运行（保存前 / 保存后 / 注入前）仍走原来的审批门禁。`memory_hooks run` 与面板「试跑」都改用它，不再用 phase+scope/kind 二次过滤。
- **附带修复**：`memory_save` 的结果渲染此前忽略了 `hook` 字段，带 `hookCode` 保存后只说「已保存记忆」，Agent 不知道脚本挂没挂上、是不是还在等批准。现在回传「随附规则代码 <id>（<时机>）：已获批准 / 用户拒绝·不会运行 / 等待批准超时·不会运行 / 当前环境无法审批·不会运行」。
- 回归守卫：`bundled-skills.test.ts` 加两条（run 走 runHookTrial、memory_save 渲染回传 hook），`hooks.test.ts` 加两条（未批准也能按 id 精确试跑且不记统计、不存在的 id 返回空）。全套 638 tests / 637 pass / 1 skipped。

## 0.35.1 — 修复 0.35.0 实机验证发现的两个问题

- **问题 1：随包技能 `memory-hook-scripts` 加载不到**。两个工具的描述都引导 Agent 用 `skill` 工具加载它，但实机 `skill("memory-hook-scripts")` 报 unknown。根因是冷启动丢注册：`mountBundledSkills` 在 apply 里用 `ctx.get('skills')` 一次性取样，而 `skills` 服务由宿主核心提供、常晚于本插件 apply 就绪 —— 取到 undefined 且不会重试，技能永久消失（与 0.8.x 那次插件冷启动丢注册同一个坑）。改为在 apply 里用 `ctx.inject(['skills'], scope => mountBundledSkills(scope))` 等服务就绪后再挂，且放在独立 inject 回调里，不把整条 entry 拖成 PENDING。
- **问题 2：hook 审批卡体验误导**。0.35.0 的 `mode='hook'` 审批复用普通"写入可见域外"的文案，既不说明"这是要在进程里运行的代码"，还把代码 `\n` 压成一行、只截 180 字 —— 用户看不清就难以判断该不该批准（实测提交钩子后等到 5 分钟超时）。现在审批卡有专属分支：标题「提交了一段规则代码，需要你批准后才能运行」、按钮「批准这段代码」、代码用 `<pre>` 原样展示（保留换行、最高 260px 可滚动）、标出「规则代码 / 待批准 · 批准后运行」，不再显示误导性的 `custom:*` 作用域。
- 回归守卫：`source/memory-plugin/test/bundled-skills.test.ts` 锁住「必须用 inject 注册技能」「frontmatter 合法」「工具描述点名技能」「审批卡有 hookMode 专属文案与 `<pre>` 代码展示」四条。全套 634 tests / 633 pass / 1 skipped。

## 0.35.0 — 规则记忆可附带可执行代码：保存前校验 / 保存后观察 / 注入前解析

- **规则从"写给模型看的话"变成"代码强制"**：`kind=rule` 的记忆此前只是常驻系统提示里的一段文字，模型可能记错、漏做、或压根不看。「记忆内容必须是『概括：正文』格式」这类**能写成检查**的规则，现在可以附带一段脚本，由插件在固定时机替你运行 —— 校验不通过就**直接拒绝这次保存**，不靠模型自觉。
- **三个运行时机**：`before-save`（落盘前校验，脚本返回 `{ok:false,message}` 拒绝写入并把理由原样回给模型，让它自己改对后重试）、`after-save`（落盘后观察，只附注、不阻断、不改写）、`before-inject`（进入上下文前解析，可返回 `{content}` 改写正文、`{drop:true}` 丢弃整条）。规则段与摘要都走注入前解析，改完真的生效。
- **代码不进记忆检索**：钩子存在 `<storeDir>/hooks.json`，与 `scopes.json` / `settings.json` 同级 —— 不是记忆记录、不进 JSONL、不进向量索引；`memory_search` / `memory_list` / 摘要 / 自动召回都看不到它，只有 `memory_hooks` 和面板能读。
- **node:vm 沙箱 + 硬超时**：新上下文、`codeGeneration.strings=false` 关掉 `eval` / `new Function`、没有 `require` / `process` / `fetch` / 定时器，数据以 JSON 文本在沙箱内 parse（宿主对象一个都不进上下文）；模块体与每次调用都套超时（默认 120ms，夹在 20~5000ms），死循环会被中断而不是挂住 DSH。编译按代码指纹缓存。
- **脚本崩了不等于校验不通过**：抛异常 / 超时只记一次告警并**放行**这次操作 —— 否则一段写坏的校验器会让整个记忆系统无法写入，等于丢数据。想拒绝就必须**正常返回** `{ok:false}`。错误计数进 `errorCount` / `lastOutcome`，面板上一眼可见。
- **带代码的规则要用户批准一次**：首次保存（或代码改动后）向用户弹一次审批（`mode='hook'`，展示完整代码与时机），批准记的是**代码指纹 sha256** —— 同一段代码不问第二遍，改一个字符就重新变回待批准。没有审批通道（老宿主 / 测试）时**保守拒绝**：代码保持未批准、永远不会执行，也不干等 5 分钟超时。
- **未批准 = 绝不执行**：审批闸门放在 `HookStore.forRun()` 里而不是各个调用点（调用点有保存前 / 保存后 / 注入前 / 试跑四处，漏一个就是绕过路径）。`requireApproval:false` 时视为自动批准。
- **两个新入口**：①`memory_save` 增加 `hookCode` / `hookPhase` / `hookName`，随规则一起登记；②第 8 个工具 `memory_hooks`（`list` / `get` / `save` / `delete` / `approve` / `enable` / `disable` / `run`），`run` 可拿一段样例正文试跑而不写记忆。两个工具的 description 都引导 Agent 先加载随包技能 `memory-hook-scripts`。
- **随包技能 `memory-hook-scripts`**：插件注册 skill provider（rank 600，可被用户技能覆盖），代码与文档同版本发布；`SKILL.md` 讲入口函数、`memory` / `ctx` 字段、返回约定、沙箱边界与上手流程，`references/examples.md` 给 8 个现成脚本（格式校验、指代检测、标签、凭据、注入前脱敏 / 截断 / 丢弃、保存后观察）。代码改完 SKILL.md 下一次加载即生效（注册表只缓存目录）。
- **面板新增「规则代码」标签页**：列表显示时机 / 适用范围 / 是否待批准 / 运行与拒绝 / 出错统计 / 最近结局，支持逐行编辑、启停、删除、拿样例试跑；设置区可关总开关、调超时、关掉"Agent 提交代码需我批准"。**用户本人保存的代码视为已批准**（否则改完还得再点一次批准），与 Agent 提交的审批路径分开。新增 `GET/POST /memory/api/hooks` 六个动作（save / approve / delete / run / settings / list）。
- **包装层转发**：新增的 11 个钩子方法全部在 `CordisMemoryService` 上显式转发（面板与工具拿的是包装实例，漏一个就是 undefined —— 0.32.0 的归档 / 屏蔽整体失效过），`service-delegation.test.ts` 锁死。
- 测试：新增 `source/memory-local/test/hooks.test.ts`（30 例：沙箱隔绝 / 超时 / JSON 边界 / 返回值归一化 / 指纹审批 / 三时机 / 崩溃放行 / 设置持久化）、`source/tool-memory/test/hooks-tool.test.ts`（12 例）。全套 630 tests / 629 pass / 1 skipped。

## 0.34.1 — 修掉首次安装必撞的 GitHub 匿名限流（issue #5）

- **问题（issue #5）**：第一次装向量后端就失败，提示「安装失败：GitHub API 限流（未认证请求每小时 60 次），请稍后重试」。用户照着「稍后重试」永远重试不好 —— 匿名额度是**按出口 IP** 算的，公司 / 校园网 / CI 里别人的进程随时会把它吃光；而且这条文案把**所有 403** 都当成限流，代理拒绝、区域策略、token 权限不足全被伪装成「等一会儿就好」。旧实现在一次 CUDA 安装里还会把发行版列表查两遍（主包一次、cudart 伴生包一次），多点几次按钮，60 次额度就没了。
- **判定改为看响应头，不看状态码**：只有 `x-ratelimit-remaining: 0`、429、或带 `retry-after` 的 403 才算限流；其余 403 按 `查询 llama.cpp 发行版失败：HTTP 403（url）` 照实报，不再把网络 / 权限问题误导成「限流」。
- **限流文案重写**：说清是谁的额度用完了、`x-ratelimit-reset` 换算成本地「几点恢复」、以及在匿名状态下直接给出解决办法 ——「设置 `GITHUB_TOKEN`（或 `GH_TOKEN`）后重试，额度升到 5000 次/小时」。有 token 仍被限流时报另一套口径（5000 次/小时），不再冤枉成「未认证」。
- **支持 token**：`InstallerOptions.token` 显式注入优先，否则读 `GITHUB_TOKEN` / `GH_TOKEN` 环境变量。**只发给 `api.github.com`** —— 模型下载源是 hf-mirror / modelscope / huggingface 这些第三方主机，把 GitHub token 发过去等于泄漏凭据（有测试锁住）。
- **一次安装只查一次发行版**：主包与 CUDA 伴生包共用同一份列表（此前 `resolveRuntimeAsset` 与 `resolveRuntimeCompanion` 各查一次）；换风味重装时缓存会重置，不会拿上一轮的结果。
- **加了降级通道**：发行版列表写到 `<root>/llamacpp/.releases-cache.json`（15 分钟 TTL，随运行时目录一起被卸载清掉）。接口失败时用它把安装走完，并在进度消息里明说「改用 N 分钟前的缓存结果」—— 限流不该让用户卡住，也不该让人误以为拿到的是最新构建。
- 测试：`embed-install.test.ts` 把「403 一律算限流」的旧用例改为按响应头判定，新增「403 但无限流头时不误判」「token 只给 api.github.com、第三方源不带」「CUDA 安装只查一次列表」「限流时退回缓存并说明」四例。全套 587 tests / 586 pass / 1 skipped。

## 0.34.0 — 让 Agent 真的会主动屏蔽：把 memory_block 写进常驻策略段与注入头部

- **问题**：0.32.0 就做出了 `memory_block`，工具、存储、审批矩阵、`blockFilter` 全链路都在，但**模型从来不用它**。实测现象是「明明有一堆与当前项目无关的记忆（别的项目、别的插件的发布流程与踩坑）反复被注入，Agent 一直忍着」。原因不在功能而在**可发现性**：模型每轮唯一必读的记忆文本是 `POLICY_TEXT`（常驻 `## 记忆系统` 段）加摘要 / 召回的头部，这三处**一处都没提过 `memory_block`** —— 策略段列了 `memory_search / memory_list / memory_get / memory_save / memory_forget / memory_scopes` 六个工具，唯独漏掉屏蔽；摘要头部和召回头部还都写着「删除用 memory_forget」，等于把唯一的降噪动作指到了**删除**上。工具自己的 `description` 写得再全也没用：不先调用它就看不到。
- **策略段补上工具与判断口径**：工具清单加入 `memory_block`；新增一段「记忆里出现与本次任务无关的条目时，主动降噪而不是忍着」，给出可执行的四条口径 —— ①一条记录连续两轮以上出现在注入里却对当前任务没用 → 按 `id` 屏蔽（会话级、不审批、不删数据、`action="unblock"` 可复原）；②只有整个作用域确实与本工作区无关时才按 `scope` 屏蔽（会弹审批、影响面大）；③不确定是否无关就先别屏蔽，**屏蔽是降噪不是清理**；④不要用 `memory_forget` 删别人的记忆。
- **摘要头部改口径**：`renderDigest` 的 HEADER 从「删除用 memory_forget」改为「无关条目用 memory_block 屏蔽，过时/写错的才用 memory_forget 删除」；标签索引的 HINT_FOOTER 同样补一句「与本轮无关的用 memory_block 屏蔽」。
- **召回头部改口径**：`renderRecallBlock` 的头部不再教「用 memory_forget 删除」，改为「与本轮无关的用 memory_block 屏蔽，可逆、不删数据」。
- **`memory_block` 计入记忆工具集**：`MEMORY_TOOL_NAMES` 补上 `memory_block`。它此前被当成普通工具，两个后果：①屏蔽调用不留轨迹锚点，审计里查不到「这次为什么突然安静了」；②`reason` / `description` 里一旦出现被监控的标签词（例如「与 release 流程无关」），会**反过来触发一次高风险召回** —— 降噪动作把噪声又拉回来。
- **工具描述同步**：`memory_block` 的 description 明确写出「**主动使用**：召回 / 摘要反复注入明显属于别的项目或技术栈的记录时，按记录 id 屏蔽而不是忍着或删掉」。
- 测试：新增 `source/memory-inject/test/policy.test.ts`（3 例：策略段必须含 `memory_block` / 无关 / 不删除 / unblock / 弹审批代价，摘要头部与召回头部各自的口径），`apply-audit.test.ts` 新增「memory_block 也被当成记忆工具：留轨迹锚点、不因参数里的标签触发高风险召回」。全套 583 tests / 582 pass / 1 skipped。

## 0.33.0 — 屏蔽不再在总面板折叠；会话面板拆成「记录 / 审计」两页

- **问题（0.32.0 的一处设计错位）**：屏蔽按**会话 / 工作区**生效，但总面板（侧栏 / 设置）没有 agent —— 服务端一直调 `scopeCatalog(undefined)`，只能拿到兜底项目键那一层。于是「显示已屏蔽」开关几乎永远无效：**会话级屏蔽在总面板里根本不存在**（它连自己的会话 id 都没有），工作区级屏蔽也只在兜底项目键恰好等于真实工作区时才冒出来。更糟的是它会把用户**本来想看的记录藏起来**，而开关上看不出这是"判不准"还是"真的没有"。
- **总面板改为老实列全部**：移除 `showBlocked` 状态、工具栏的「显示已屏蔽 N」、作用域行上的「已屏蔽 · 工作区级 / 会话级」徽标、每行的「解除屏蔽」按钮，以及 `unblockScope()`。`/status` 与 `/records` 也不再传 `blocked` / `blockedLevel` —— 与其给一份"半真"的状态，不如不给。**归档照旧**（它不依赖会话，总面板判得准）：默认折叠、「显示已归档 N」、徽标、「解除归档」全部保留。
- **会话面板的「记忆」页拆成两个标签页**（`conversation.view`，id 仍是 `memory`）：**记录**（在左，默认打开）与本会话的**审计**。日常真正要看的是"我这个会话记了什么"，所以记录在前；审计保持原样（真实空状态，不补造数据）。
- **「记录」页只列这个会话权限范围内的记忆**：新增 `GET /memory/api/session-records?session=<id>`，带着真实会话 id 走 `resolveReadScopes(agentLike)` 解析可见域（会话 + 项目 + global + 工作区绑定，显式「记忆范围」优先），归档作用域不列，记录按更新时间倒序。返回 `{ session, workspace, scopes, records, blockedCount }`。
- **屏蔽感知搬到这里**：`listBlocks(agentLike)` 一次算出该会话**生效**的屏蔽（会话链含父会话 + 工作区级），同一目标以工作区级为准，记录级按 `recordId` / 前缀匹配。默认折叠被屏蔽的记录并给出「显示已屏蔽 N」，勾上才列出来，卡片带「已屏蔽 · 工作区级 / 会话级」徽标与「解除屏蔽」。每条记录还带上**屏蔽自己的 id**（`blockedId`），解除时按 id 精确删那一条，不会顺手带走别的屏蔽。
- **修掉一处会让功能整体失效的漏转发**：面板通过 `ctx.get('memory')` 拿到的是 `CordisMemoryService` 包装实例，而 0.32.0 的归档 / 屏蔽方法只加在 `LocalMemoryService` 上、**包装层没转发**。真实 profile 里 `memory.listBlocks` / `unblock` / `archiveScope` 全是 `undefined`，面板的「解除归档 / 解除屏蔽」点了没反应，`/status` 的 `blocked` 字段永远是空 —— 而单测直接 `new LocalMemoryService`，所以完全看不见。现在 `archiveScope` / `restoreScope` / `archivedProjectScopes` / `blocksFor` / `listBlocks` / `sessionBlocks` / `workspaceBlocks` / `isScopeBlocked` / `isRecordBlocked` / `unblock` / `clearBlocks` / `requestBlock` 全部显式转发，并在 `service-delegation.test.ts` 里锁死。
- **记录卡新增可选 `onUnblock`**：只有会话面板的「记录」页传，主面板不传 —— 「解除屏蔽」从此只会出现在算得准层级的地方。
- 测试：`archive-blocks-api.test.ts` 改为锁新口径（`/status` 不再带 `blocked`、`/session-records` 默认折叠 + 计数 + `blocked=1` 列出 + `blockedId` + 解除后回到列表），新增「会话记忆视图：记录 / 审计 两个标签页，记录在左且默认打开」与「记录页：显示已屏蔽 才列出屏蔽项，解除走 `/blocks` restore」两例，`service-delegation.test.ts` 加一例锁转发，`记忆视图用 composer overlay 占满高度` 加一条 `.mem-recs-scroll` 滚动契约。全套 579 tests / 578 pass / 1 skipped。

## 0.32.0 — 作用域归档（会话 / 项目）+ Agent 主动屏蔽（会话级 / 工作区级）

- **两件不同的事，两个不同的机制**：**归档**是生命周期事实（会话被归档、工作区被从侧边栏移除），没有审批通道，恢复时自动复原；**屏蔽**是 Agent 主动降噪（「这条与本轮任务无关，别再出现」），可以随时解除。两者都不删除数据，都不改读写权限，但在检索、注入、目录里效果一样：**看不见**。代码里也刻意分成两套 deny reason（`SCOPE_ARCHIVED` / `SCOPE_BLOCKED`），因为它们该给用户的解释完全不同。
- **可归档的只有会话作用域与项目作用域**：会话作用域由宿主生命周期驱动（0.30.0 已有 `session/created` 自动建 + 归档冻结）；项目作用域绑定工作区路径，归档记录持久化在 `archive/project.json`（`ScopeArchiveStore`，原子写、坏文件容错）。`global` 与自定义作用域**拒绝归档**（`SCOPE_NOT_ARCHIVABLE`）—— 它们的生命周期不属于任何工作区，归档它们只会变成「悄悄藏起来」。
- **工作区删除 / 重加自动对账**：`setWorkspaceExistsLookup()` 注入对宿主 `workspaceRegistry` 的存在性查询，`reconcileArchivedScopesNow()`（5 秒节流，`force` 参数给测试与手动刷新用）在每次 `scopeStats()` / `scopeCatalog()` 前跑一次。工作区消失 → 归档条目标 `dormant`（**记忆继续保留、继续不参与检索**）；工作区重新出现 → **自动解除归档**。宿主查询返回 `undefined`（服务未就绪）时保持现状 —— 一个死掉的服务绝不能悄悄删掉用户的归档。
- **Agent 侧新增 `memory_block` 工具**（第 7 个工具）：`action: block | unblock | list`。屏蔽分两层——**会话级**（只影响本会话及其子 Agent）与**工作区级**（影响该工作区所有会话，含历史与将来）。目标可以是**作用域**（`scope`）或**记录**（`id` / 8 位前缀）。存储 `blocks/session/<id>.json` / `blocks/workspace/<sha1>.json`，每文件上限 500 条、原子写、空文件自动删除。
- **审批矩阵（用户口径，锁死在测试里）**：按**作用域**屏蔽 → 弹审批；**工作区级** → 弹审批；目标是**硬性规则**（`kind='rule'`）→ **一律弹审批，即使按 id、即使是会话级**（规则不能被静默丢弃）。只有「会话级 + 按记录 id / 前缀 + 不是规则」这一种不弹审批：影响面只有本会话的一条记录，模型自己就能撤销，弹卡只会打断工作流。审批卡的 `mode='block'` 有专属文案：「确认后它将不再出现在检索、注入与作用域目录里；数据不删除，随时可以解除。」
- **屏蔽真的生效**：`search` / `list` / `listSync` / `getByIds` / 注入 / 规则段 / 过程段 / 目录 `initialRecords` 全部走同一个 `blockFilter`（一次解析、多次判定，支持只给 `sessionId` + `scopes` 的注入链路）。被屏蔽的作用域**不再接受 Agent 写入**（`SCOPE_BLOCKED`）—— 写进去的记忆自己看不见，等于静默丢失；面板（不带 agent）不受此限。
- **面板**：「记录 → 作用域」默认**折叠**已归档与已屏蔽的行，工具栏给两个计数开关（「显示已归档 N」/「显示已屏蔽 N」），每行带徽标（「已归档」/「已屏蔽 · 工作区级」）与「解除归档」/「解除屏蔽」按钮；「记忆」列表默认同样不列这两类记录，`/records?archived=1&blocked=1` 才带上，且**用户显式选了一个作用域时不折叠**（那一刻他就是要看这一份）。新增 `GET/POST /memory/api/archive`（列出 / 归档 / 解除）与 `GET/POST /memory/api/blocks`（按层级列出 / 屏蔽 / 解除）；`/status` 透传 `archived` / `archivedKind` / `blocked` / `blockedLevel`。
- **面板解除不需要 agent 反推**：`unblock()` 新增 `key` 参数（会话 id 或 `project:<路径>`），面板直接指名哪一层的那一份；`workspaceBlocks()` 与 `unblock()` 都对 `project:` 键走 `canonicalScope` —— 否则 `project:D:/x` 与落盘的 `project:D:\x` 永远匹配不上，表现为「点了解除没反应」。
- **修掉的一处不一致**：`getByIds()` 原先把归档判定写死成 `archivedSessionScopes()`（只认会话作用域），项目作用域归档后 `memory_get` 仍能取回正文；改为 `archivedScopeKeys()`，与 `search` / `list` / `listSync` 同源。
- 测试：新增 `source/memory-local/test/block-archive.test.ts`（15 例：归档往返 / 幂等 / 非项目键拒绝 / 坏文件容错 / dormant 与自动恢复 / 宿主对账 / 屏蔽存储往返与 key 不匹配忽略 / 按 id 不审批 / 按作用域要审批 / 规则要审批 / 工作区级影响兄弟会话但不串工作区 / 会话级不串会话 / `blockFilter` 的 `sessionId`+`scopes` 形态）、`source/tool-memory/test/block-tool.test.ts`（11 例：参数校验 / 三种结局文案 / 规则提示 / 旧 provider 501 / 注册表 / 渲染）、`source/memory-panel/test/archive-blocks-api.test.ts`（6 例：归档往返与检索立即失效 / 非项目键报错 / 400 / 屏蔽后 `/status` 带层级 / 会话级与工作区级互不误伤 / 缺参数 400）。全套 576 tests / 575 pass / 1 skipped。

## 0.31.0 — 记忆树标签页新增「星图」视图（Obsidian 式，带纵深）

- **问题**：记忆条目上百条之后，记忆树的三层结构（作用域 → 类型 → 记录）依然清楚，但它只回答「这条挂在哪儿」，**看不出记忆堆在什么地方、哪个作用域已经膨胀**。用户要的是「参考 Obsidian 那种有点 3D 的、看起来高级且清晰」的第二视角。
- **二级切换**：记忆树标签页顶部新增「**记忆树** / **星图**」两个子标签，两个视图共用同一份状态 —— 搜索、作用域筛选、类型筛选、修正连线开关、选中记录、折叠的作用域、缩放全部共享，来回切换不会丢掉刚筛的那一半。
- **星图布局（纯函数，无随机量）**：每个作用域是一颗星，大小随记忆条数增长（`hubR + min(7, sqrt(n)*1.5)`）；它下面的记忆按**黄金角螺旋**（2.39996 rad）铺成同心环，第 i 个点落在 `hubR + hubPad + ring*sqrt(i+0.45)`，因此不需要物理模拟也不会互相压住，同样的数据永远得到同一张图（截图与测试都靠这一点）。
- **纵深感**：每个点带 `z ∈ [0,1]`，越靠外环越小（`nodeR*(1.42-0.62z)`）、越暗（`--z-op`）、越模糊（`--z-blur`），并用 `z-index` 排前后；簇之间用确定性斥力松弛 + 有界外扩收尾，保证簇与簇之间留出空隙而不是贴在一起。
- **星与轨道环**：每颗星画一圈轨道环（该簇记忆的真实外沿），外加一层柔光，让散点聚成有边界的「星团」；**点星心折叠 / 展开**它下面的记忆，和记忆树共用同一份折叠状态 —— 两边看到的永远是同一棵树。折叠后星变暗、轨道环消失。
- **标签克制**：默认只给「命中 / 邻域 / 选中 / 悬停」的点显示标签，全部常显会把星团糊成一片（这也是 Obsidian 图谱默认不标全节点的原因）；星名挂在轨道环上方，不压记忆点。
- **悬停聚焦**：只点亮「这个点 + 它的星 + 修正关系另一端」，其余淡出；修正关系画成金色虚线，与记忆树同一套语义。
- **样式**：只用宿主 `--dsw-alias-*` token + `color-mix()`，浅色 / 深色主题自动跟随；类型色是唯一硬编码的颜色（与记忆树一致），修正线仍是 `#D9A441`。
- **修掉的渲染坑**：① `.gnode .orb` 原为 `position:relative;display:block`，在定宽定高的 flex 盒里没有内在尺寸 → 圆点变 0×0，屏幕上只剩外发光；改为 `position:absolute;inset:0`。② `.graph-canvas` 以 `0 0` 为 transform-origin 且没有居中，缩小时整张图往左上角塌；改为居中定位 + `transform-origin:50% 50%` + 负半宽 margin。③ 簇布局原先用 `baseRadius*1.7` 往外拽，与斥力互相抵消，簇仍然相碰；改为纯斥力 + 有界外扩（`worst<=1.004` 退出）。
- 测试：新增「星图布局：每个作用域一颗星、记忆按同心环铺开、越靠外越远越小」（螺旋半径上限从 `GRAPH_METRICS` 推导而非硬编码、轨道环包住最远记忆、折叠 / 筛选 / 搜索只标记不裁剪、同输入两次结果 `deepEqual`）、「记忆树标签页：二级切换在记忆树与星图之间切，筛选状态跟着走」、「星图节点有实际尺寸、连线真的落在 svg 里」（三条 CSS 回归断言，对应上面三个渲染坑）。全套 544 tests / 544 pass。

## 0.30.1 — 修复 CUDA 运行时安装把 cudart 伴生包当成主包（issue #4）

- **问题（issue #4）**：面板选「CUDA（显卡）」点「下载并安装」，报「安装失败：解压完成但没找到 llama-server.exe：cudart-llama-bin-win-cuda-12.4-x64.zip 的目录结构可能变了」。根因是资产匹配正则**只锚了结尾、没锚开头**：CUDA 主包 `llama-b<构建号>-bin-win-cuda-12.4-x64.zip` 与伴生包 `cudart-llama-bin-win-cuda-12.4-x64.zip` 共享同一段 `-bin-win-cuda-12.4-x64.zip` 后缀，而 llama.cpp 的 release 资产顺序**不保证**主包在前（b12023 实测 cudart 一族排在 `llama-*` 之前）。安装器按数组顺序取第一个命中，于是把只有 cudart / cuBLAS 的伴生包当成运行时：约 267 MB 的 CUDA 主包没下，解压出来当然没有 `llama-server.exe`；随后 companion 正则又命中同一个文件，「复用」后错误信息里就出现了 cudart 包名。Linux 的 `cudart-…-bin-ubuntu-cuda-12.8-…tar.gz` 同理。
- **修复**：`runtimeAssetPattern` 所有主包分支补开头锚定（win32 / linux / darwin × cpu / vulkan / cuda，如 `/^llama-.*-bin-win-cuda-12.4-x64\.zip$/`），伴生包保持 `/^cudart-.*…/`，两类正则从此互不重叠；构建号仍写在中间、不硬编码。只有 cudart、没有主包的发行版会走既有的「找不到风味包 → 退回 CPU 包并说明原因」分支，而不是装出一个缺 exe 的目录。
- **已踩过坑的用户**：旧版误下的 `cudart-llama-bin-…zip` 正好就是新版要用的伴生包，重试时按「已存在，跳过下载」直接复用（不再白下约 373 MB），主包另下后两个包一起解压，`llama-server.exe` 落地即装完。
- 测试：`test/model-install.test.ts` 用 b12023 的 38 个真实资产名做回归——cudart 排在主包前时 CUDA 主包仍选中 `llama-*`、companion 选中 `cudart-*`；4 个受支持平台组合（win32 / linux × x64 / arm64）全覆盖；名单倒序不影响结果；6 平台 × 4 风味遍历全名单验证主包 / 伴生包正则互斥。`test/embed-install.test.ts` 的正则逐字断言同步为首尾锚定，并新增**离线全流程**用例：把 cudart 放在资产列表最前，用注入 fetch 跑完「查发行版 → 下主包 + 伴生包 → 解压 → 下模型」，断言真正请求的是 `llama-*` 主包且最终 `phase=done`、`llama-server.exe` 落地（旧代码在这个用例上必红）。另用 b12023 线上 release JSON 实跑确认 win32-x64 CUDA → `llama-b12023-bin-win-cuda-12.4-x64.zip` + `cudart-llama-bin-win-cuda-12.4-x64.zip`。全套 541 tests / 540 pass / 1 skipped（`multiprocess.test.ts` 需真起子进程）。

## 0.30.0 — 会话作用域绑定会话生命周期（创建自动建 / 归档即冻结 / 恢复即复原）

- **问题**：会话作用域此前只在第一次写记忆时才懒创建，且与宿主的会话生命周期完全脱节 —— 会话归档后，它的 `session:<id>` 作用域与记忆仍然"存在"，跨作用域检索、面板、`memory_get(id)` 都能碰到；恢复 / 归档也没有任何可见语义。用户想要的是：会话创建时作用域就已存在，归档时连同记忆一起冻结，恢复后原样回来。
- **创建**：`provider/apply.ts` 订阅宿主 `session/created`（顶层会话；子 Agent 沿用父会话作用域），调用新增的 `ensureSessionScope(sessionId)` —— 只写 `scope-meta`（用途：「会话作用域：仅本会话可见的过程记忆；随会话归档与恢复（系统自动创建）」/ `createdBy: system` / `status: ready`），**不写任何记忆**，幂等、不覆盖用户改过的用途。监听器全程 try/catch：`session/created` 抛错会回滚会话创建，记忆侧失败绝不能影响宿主。启动时 `ctx.inject(['sessions'])` 给已存在的会话补建。
- **归档 = 冻结（实时判定，不复制状态）**：`LocalMemoryService.setArchivedSessionLookup()` 注入对宿主 `workspaceRegistry.archivedSessionIds` 的**实时**读取（不缓存、不落盘）。`authorize()` 新增 `archivedScopes` 上下文：归档作用域 `discover` 仍允许（目录/面板要能看出「已归档」），`read` / `write` / `delete` 一律 `SCOPE_ARCHIVED`（`requestable=false`，没有审批放行路径）。`search` / `list` / `listSync` / `getByIds` 直接跳过归档作用域 —— 不是过滤结果，而是根本不加载它的 store，所以恢复时无需重建索引。
- **归档期间不清理**：小时级 housekeeping（过期记录清理 + 容量淘汰）与 dispose 时的清理都跳过归档作用域（新增 `runHousekeeping()` 作为定时器与测试共用的入口）；数据文件 `.jsonl` / `.vec` 原样保留。
- **目录与面板**：`scopeCatalog` 每项新增 `archived?: boolean`，`accessStatus` 新增 `'archived'`；归档作用域的 `records` 仍返回（归档不是权限边界，条数可见），`readable/writable/canRequest*` 恒 false。`memory_scopes` 渲染成「N 条 · 已归档 · 恢复会话后自动恢复读写」；面板「记录 → 作用域」每行显示「已归档」徽标（`/status` 透传 `archived`）。
- **恢复**：宿主归档集合移除该 id 后，下一次判定就恢复正常 —— `search` / `list` / `getByIds` 立即可用，`memory_get` 按原 id 可取，`authorize` 回到普通策略。没有任何"恢复动作"需要执行。
- 测试：新增 `source/memory-local/test/session-archive.test.ts`（3 个用例：自动创建与幂等 / 归档冻结与恢复复原 / 冻结期间不清理），覆盖 `search`、`listSync`、`getByIds`、`authorize`、`scopeCatalog`、`save` 拒绝与数据文件保留；全套本地 / 工具 / 注入 / 面板测试通过（`multiprocess.test.ts` 需真起子进程，在受限沙箱里 EPERM，与本改动无关）。

## 0.29.0 — 作用域用途 / 别名可编辑（用户 + Agent）

- **问题**：0.28.0 之后「作用域用途」成了检索范围外清单里唯一的信息来源，但它**只能写不能改**——Agent 想补一句用途只能靠 `memory_save` 的 `scopeDescription`（还要顺带写一条记忆），面板则完全没有编辑入口；别名更只在 `memory_save({ path })` 那一瞬间能设，设错了只能改文件。于是第一次随手写的用途会一直错下去。
- **Agent：`memory_scopes` 新增 `action="edit"`**：`scope` 必填，`scopeDescription` / `scopeName` 至少给一个（省略 = 这次不动它，空串 = 清空用途 / 移除别名）。写权限与写入记忆同一把锁（`write` 开关 / 绝对限制 / 范围外），**范围外不弹隐式审批**——编辑元数据不是一条可勾选的记忆，改为明确提示先用 `action="request", permissions:["write"]` 申请。结果只回「改成了什么」（`{ scope, description?, name? }`），渲染成「用途：… / 别名：…」，空串分别渲染成「已清空（回退到按类型的默认描述）」「已移除」。
- **用户：面板「记录 → 作用域」每行「编辑」**：用途 textarea + 别名输入框（global / session 不显示别名字段，并说明原因）+ 保存 / 取消；保存走新增的 `POST /memory/api/scope-meta`，成功后重新拉 `/status`（别名会影响展示名与下拉）。用途编辑框**只预填手写的那句**：`/status` 新增 `descriptionSource: 'custom' | 'default'`，按类型补的默认描述不预填（否则一保存就把默认文案固化成手写内容）；别名留空保存即移除。
- **provider**：`describeScope` 的空白描述从「报错」改成「清空」（写空串，**保留 createdAt / generation / createdBy** —— 删元数据会让按 generation 绑定的会话授权失效）；`scopeCatalog` 对空描述回退到按类型的默认描述，与「从没写过」展示一致。新增 `renameScope(scope, name)`：非空走 `ScopeNames.claim`（统一校验、重名 `SCOPE_NAME_TAKEN`），空串 / undefined = 移除；`global` / `session` 拒绝（`SCOPE_NAME_UNSUPPORTED`，显示名跟随类型与会话 id）；别名仍可当作用域参数用（`scopeKeyForName`）。
- **接口**：`POST /memory/api/scope-meta { scope, description?, name? }`——只允许改目录里看得见的作用域（未知作用域 404，避免把用途写到一条永远读不到的元数据上），什么都没给 400，旧 provider 501；`/memory/api/status` 每项新增 `descriptionSource` 与 `name`（别名），「删光记录但写过用途」的行也带别名。
- **讲清楚**：注入的「记忆系统」常驻段新增一条「用途与别名可以改」；`memory_scopes` 的工具说明与三个 editing 参数的说明同步。
- 测试：新增 provider「清空保留 generation / 目录回退默认描述」「别名设置 / 移除 / 重名 / 非法名 / global、session 拒绝」、工具「edit 更新两项 / 只改一项 / 空串清空 / 两个都没给报错 / 范围外要求先申请写权限」、面板「POST /scope-meta 往返 / 404 / 400 / 501」「作用域页编辑保存与默认描述不预填」等用例；全套 533 tests / 532 pass / 1 skipped（`multiprocess.test.ts` 需真起子进程）。

## 0.28.0 — 范围外命中只列作用域；面板「记录」页拆成记忆 / 作用域两个子标签页

- **问题（真机工具结果）**：0.27.0 的 `outOfScope` 给的是**条目索引**（id / score / 类型 / 标签 / 短摘要），于是 `memory_search` 的结果里会跟出一大段范围外记忆的摘要——它们既不是可见结果的延续，又长得跟普通命中一样，模型很容易把这段摘要当成「已经读到的内容」直接引用。同一段文字还出现两次：清单头写「范围外命中：…（各几条）」，末尾的 `withheld` 说明又写「另有 N 条…索引已列在**下方**」——实际它排在最后，结构和顺序都是乱的。
- **检索只给作用域**：`outOfScope` 收窄成 `{ scopes: [{ scope, records, description, requestable }] }`。**不再返回任何条目级信息**（连 id / 摘要都没有）——范围外只暴露「命中了哪个作用域、几条、这个作用域是干什么的、能不能走审批」。`description` 与 `memory_scopes` 目录同源（`scope-meta` 手写优先，没写过按类型补 0.27.0 的默认描述），`requestable=false`（用户关掉可读 / 作用域被关闭）的条目标成「不可申请」，避免模型去走一条走不通的审批。
- **渲染不再重复**：清单单独成块，一行一个「名称（条数 · 可申请性）：用途」，头部写「只列作用域与用途，不含条目内容：N 个作用域 / M 条」，尾部只留一条取正文的路径说明；有清单时**不再叠加** `withheld` 的 `out-of-scope` 那段（同一件事说两遍），旧文案里「索引已列在下方」的错序也消失。
- **面板记录页拆两个子标签页**：`记录` 里新增「**记忆** / **作用域**」二级切换。记忆侧保持原样（统计 / 工具栏 / 语义检索 / 新建 / 列表）；作用域侧列出每个作用域的名字（带 `global:` / `project:` / `session:` / `custom:` 前缀）、**用途**、记忆条数、待嵌入与最近更新时间，支持按名称 / 用途 / 键筛选，点「查看记忆」直接切回记忆子标签页并按该作用域过滤。`/memory/api/status` 每项新增 `description`（来自 `scopeCatalog`；没写过用途的作用域按类型补默认描述），并补上「删光记录、但写过用途」的作用域（0 条也列出）；默认三路里尚未落盘的 global / 当前项目不会凭空多出来。
- **讲清楚**：注入的「记忆系统」常驻段与可见域等级文案同步（范围外只剩作用域用途，没有摘要可引用）；`memory_search` 工具说明与 `requestApproval` 参数说明同步。
- 测试：改写 8 处旧断言（`outOfScope.records` → 作用域级 `scopes`），新增「用途取自 scope-meta 目录 / 不可申请标注」「`/status` 带用途」「删光记录但写过用途的作用域仍列出」「记录页记忆 / 作用域子标签页与「查看记忆」过滤」等用例；全套 526 tests / 525 pass / 1 skipped（`multiprocess.test.ts` 需真起子进程）。

## 0.27.0 — 范围外命中「先索引后审批」：检索不再自动弹审批；作用域目录默认描述

- **问题**：普通限制下 `memory_search` 撞到范围外命中会**立刻弹审批**，Agent 完全没有判断依据——它还不知道范围外有什么、值不值得读，用户就要先回答一次「允许 / 拒绝」。一次跨作用域的检索动辄打断用户；而审批卡上列的正文快照又太重，多数时候用户看完只是拒绝。反过来，`scopeCatalog` 里的作用域描述全靠创建者手写，没写过的目录条目一律「（未填写用途）」，Agent 想靠目录判断「这个域是干什么的」时没有信息。
- **检索默认只给索引**：范围外命中不再触发审批，改为在结果里新增 `outOfScope` 字段——命中了哪些作用域、各几条（`scopes` 聚合），加上每条的**记忆索引**（`records`：id / score / 作用域 / 类型 / 标签 / 更新时间 / 短摘要，**不含正文**）。渲染上索引独立成块，尾部注明这是「目录印象」并给出取正文的路径。`withheld` 的口径同步细分：未发起审批的范围外命中报 `out-of-scope`（新原因，提示「索引已列出，确认后再显式申请」），审批后的结局（partial / rejected / timeout）与 absolute / read-disabled / scope-disabled 沿用原口径。
- **审批改为显式发起**：`memory_search` 新增 `requestApproval` 参数（默认 false）。Agent 看完索引确认确有需要的内容后，带 `requestApproval=true` 重发同一次查询——这时才向用户发起审批，允许的条目照旧并入 `records`（0.26 行为），没被允许的继续留在索引里。`memory_get` 拿范围外 id 读正文**本来就是显式访问**，审批路径不变；`memory_scopes request` 申请作用域会话权限的路径也不变。绝对限制下**不返回任何索引**（没有审批放行路径，索引只会引诱越权尝试）；普通限制下的 description 必填校验照旧——校验的是「这次调用的用途」，与要不要弹审批无关。
- **作用域目录默认描述**：`memory_scopes list` 里没写过用途的作用域不再显示「（未填写用途）」，按类型给一句默认说明——global「跨项目共享的通用事实与偏好」、project「绑定当前工作区路径的共享记忆」、session「仅本会话可见的过程记忆」、custom「按名字聚合的跨会话记忆（建议创建时写明用途）」。Agent 手写过的 `scopeDescription` 永远优先，默认描述不落盘、不写进 scope-meta。
- **讲清楚**：注入的「记忆系统」常驻段新增两步口径（先看索引 → 确认后再 requestApproval=true / memory_scopes request，并提醒「不要凭索引摘要直接引用范围外内容」）；可见域等级说明里 normal 的描述同步改写；`memory_search` 的工具说明与参数说明同步。
- 测试：改写 4 处断言旧行为的用例（tools / access / scope-service / session-visibility），新增「默认只给索引不弹审批」「requestApproval=true 恢复审批」「absolute 无索引」「拒绝后索引保留」「默认描述 + 手写优先」等用例；`source/memory-local/test/multiprocess.test.ts` 按惯例未在受限沙箱跑（需真起子进程）。

## 0.26.0 — 作用域参数接受 `custom:` 展示前缀：自动归一，不再写「幽灵授权」

- **问题（真机复现）**：0.25.10 / 0.25.11 把所有工具输出、注入摘要与面板统一改成展示名 `<类型>:<名字>` 后，自定义作用域在 Agent 眼里只以 `custom:dsh-plugin-dev` 出现；但参数层只放行 `project:` / `session:` 两种前缀，`custom:` 属于键空间之外。于是 `memory_scopes request({ scopes: ['custom:dsh-plugin-dev'] })` 被 `canonicalScope` 原样收下、`grants.add` 只校验权限不校验键形态 —— 一条永远匹配不到记录的 grant 就这样落盘：申请结果渲染成 `custom:custom:dsh-plugin-dev → 已授予`（`scopeDisplayName` 对未知键无条件补 `custom:`），目录里又查不到（`scopeCatalog` 不含 grants），下一次 `memory_search` 重新弹审批。本机 `grants/session-91f4b9f7….json` 里同时躺着 `custom:dsh-plugin-dev` 与 `dsh-plugin-dev` 两条，相隔 35 秒。根因还包括：`memory_scopes request` 是唯一跳过 `normalizeScopeInput` 的作用域入口（其余工具都过 `resolveScope`）。
- **输入层归一**：`normalizeScopeInput` 新增 `custom:` 分支 —— 剥一层前缀后仍按自定义名严格校验（`custom:` / `custom:foo:bar` / `custom:global` 仍 `SCOPE_INVALID`，错误文案提示 `pass the bare scope name`）。`memory_scopes request` 现在和其他工具一样走 `resolveScope`：`custom:handbook` 与 `handbook` 合并成一条申请，`all` 与非法名在弹审批前就明确报错。
- **兜住旧数据**：`canonicalScope` 与 grants 解析用 `normalizeScopeKey` 把 `custom:` 折回裸键，0.25.x 写下的幽灵授权读取时自动生效，不用手工清理；`SessionGrantsStore.add` 落盘前用 `isWellFormedScopeKey` 卡形态；`scopeDefaultName` 对已带前缀的键幂等，不再渲染成 `custom:custom:...`。
- **讲清楚**：注入的「记忆系统」常驻段新增作用域写法说明；`scope` / `memory_scopes.scopes` 的参数说明补「自定义作用域传裸名，展示名会自动归一」；`scope name must not contain ':'` 的错误补可操作提示。README 第 4 节补同口径说明。
- 测试：新增 scope 归一 / 展示幂等 / grants 形态守卫 / 旧数据折回 / 工具端到端归一 / 非法名与 `all` 拒绝等 8 个用例；全套 518 tests / 517 pass / 1 skipped（`multiprocess.test.ts` 需真起子进程）。

## 0.25.14 — 侧边栏给等待记忆审批的会话显示黄点 /「待审批」

- **问题**：范围外记忆审批以前只是插件自己画在 `conversation.input.dock` 的卡片；宿主的侧边栏会话列表并不认识它，所以工具在等审批时，那一行没有系统审批 / ask 工具那样的黄点，也不会被「待审批」水线自动顶出来。宿主这两类阻塞都来自 `ctx.uiSession` 的 pending-interaction 注册表（`dsh-client-ui-approval` 发 `kind:'approval'`，`dsh-client-ui-user-questions` 发 `kind:'question'`）。
- **做法**：客户端新增 `installApprovalPresence`，通过 `ctx.inject(['uiSession'], …)`（等 `uiSession` 就绪，不在 apply 里一次性取样）注册一个 pending-interaction domain；轮询轻量审批摘要，为每条待审批发布一个**合成 interaction** `{ sessionId, kind:'approval', key:'memory-approval:<id>', toolName }`，回答 / 超时后撤销。它**不是** `PendingApproval` 实例，所以宿主的审批卡不会抢着渲染，我们自己的审批卡仍是唯一 UI；但侧边栏黄点、紧凑文案「待审批」、悬停「等待审批」、会话水线提升、以及其它插件对 `uiSession.sessionStatus` 的读取，都和系统审批完全同构。按审批 id 增删，同一会话多条审批互不顶掉；点「拒绝 / 允许」后立即同步一次，不必等下一次轮询。
- **轻量接口**：`GET /memory/api/approvals?summary=1` 新增摘要口径，只回 `id / sessionId / tool / action / mode / createdAt / expiresAt`，不复制条目正文与查询语句；provider 新增 `pendingVisibilityApprovalPresence()`。旧 provider 没有该方法时回退完整列表，客户端只读 id + sessionId，兼容不破。
- **测试**：客户端新增「待审批发布成 approval 类型、空 sessionId 跳过、同一会话多条、回答一条只撤一条、卸载清空」用例；面板新增 `/approvals?summary=1` 的「无正文 / 按会话过滤 / grant mode / 旧 provider 回退」用例。

## 0.25.13 — 「绑定」点一下立即保存；绑定不再往上下文注入提示

- **绑定即存**：记忆权限浮窗里每个作用域的【绑定】按钮以前只是草稿，必须再点「保存」才落盘——用户点完绑定看不出任何反馈，很容易以为没生效。现在点一下就走新接口 `POST /memory/api/bindings` 立即保存（再点一次 = 解除绑定），按钮先乐观更新、失败回滚原状态并把错误显示在浮窗里；「绑定」按钮的 `title` 与浮窗提示行都写清「点一下就保存」。绑定是工作区级设置（本工作区新会话的默认可见范围），与浮窗里「勾选范围 / 可读 / 可写」那份会话级草稿无关，所以**不需要**先设草稿；点「保存」时仍会幂等带上一次绑定，旧客户端 / 老服务端按原逻辑照旧生效。
- **绑定不再注入上下文提示**：`setWorkspaceBindings` 以前会给当前会话排一条「记忆权限已更新」通知。但绑定只影响本工作区**新会话**的默认范围，当前会话自己读什么并没有变，这条通知只会让 Agent 误以为自己刚被重新授权 / 撤销。现在绑定变化**不注入任何提示**；可见范围 / 会话授权的变更照旧通知（`renderPermissionNotice` 不变）。
- **服务端**：`/bindings` 只写工作区绑定，**不动**会话可见范围（这和 `POST /visibility` 带 `bindings` 的语义不同——那条会同时重置 / 写入覆盖）。绑定校验抽成 `normalizeBindings`：只接受具体作用域键（拒绝 `all` / 当前项目 / 当前会话别名）、会话作用域不能绑到工作区、重复项去重，非法输入 400 `SCOPE_INVALID`，缺 `session` 400 `SESSION_REQUIRED`。
- 测试：客户端新增「点绑定即 POST /bindings（不点保存）、再点解除、失败回滚并报错」用例，改写原有「保存带绑定」用例（绑定 POST 与可见范围 POST 分开断言）；面板新增 `/bindings` 路由用例（立即落盘、不改会话覆盖、不排提示、空数组清除、非法输入 400）；`memory-local` 的工作区绑定用例补「绑定变化不往上下文注入提示」断言。全套 507 tests / 506 pass / 1 skipped（`memory-local/test/multiprocess.test.ts` 需真起子进程）。

## 0.25.12 — `memory_save.supersedes` 明确要求传「完整 id」

- **问题**：`supersedes` 的参数说明只有一句英文 `Record id this corrects/replaces`，没说要传完整 id。而检索 / 列表 / 摘要 / 规则索引里显示的 id 全是 **8 位短 id**（`shortId`），`memory_get` 也接受 8 位前缀 —— 模型很容易把短 id 直接塞给 `supersedes`；provider 那边是按 id **精确查找**目标记录（`records.get(id)`），短 id 必然查不到，只会得到 `SUPERSEDES_UNKNOWN`，报错里也没有提示「你用了短 id」。
- **口径**：`supersedes` 的 schema 说明改成明确的中文说明 —— 必须传**完整 id（36 位 UUID）**，不能传 `memory_search` / `memory_list` / 摘要 / 规则索引里的 8 位短 id；手头只有短 id 时先用 `memory_get` 取回（它结果里每段首行的 `[id]` 就是完整 id）。同时把语义写清楚：旧记录标记为「已修正」，默认退出检索 / 规则 / 自动召回，`memory_get` 仍可查历史。
- README 第 2 节「存一条记忆」补同一段说明；`SaveArgs.supersedes` 的注释同步（行为不变，仍是精确 id 查找，不会静默接受短 id）。
- 测试：`source/tool-memory/test/tools.test.ts` 增加守卫用例 —— `supersedes` 的说明里必须出现「完整 id」「8 位短 id」「memory_get」，防止以后再被改回一句模糊英文。全套 505 tests（新增 1）/ 504 pass / 1 skipped（`memory-local/test/multiprocess.test.ts` 需真起子进程）。

## 0.25.11 — 「记忆权限」浮窗里能直接看到真实键；摘要里的自定义作用域补 `custom:` 前缀

- **浮窗露出完整键**：显示名与真实键不一致时（项目别名 → 完整路径、会话短 id → 完整 uuid、自定义名 → 裸键），作用域行的名字下面多一行等宽小字，就是完整键。**不做手工截断**——键保持原样，放不下由 CSS 按容器宽度省略（`text-overflow:ellipsis`），窗口变宽就多显示几个字符。名义上相同（例如没有别名的项目作用域 `project:D:\w` 显示名就是键）则不再重复一行。
- **`title` 统一成「显示名 → 真实键」**：记录卡作用域徽标、记忆树节点、审批卡的作用域 pill、浮窗行名称的悬停提示都按这个格式（显示名与键相同时只给键）。项目作用域因此一眼能看出「别名是哪，路径是哪」。
- **摘要里的自定义作用域**：会话第一步注入的摘要 / 标签索引里，作用域是**紧凑分类词**（全局 / 项目 / 会话）；自定义作用域以前直接吐裸名字（`· handbook`），和分类词混在一起分不清，现在是 `custom:handbook`。
- **不改真实键**：键仍是 `global` / `project:<路径>` / `session:<完整 uuid>` / 自定义裸名，存储、配置、授权、绑定与历史记忆都不迁移，无需重建向量。
- 测试：新增「只有显示名与键不同才渲染键行」「键行靠 CSS 省略、不手工截断」「`scopeTitle` 的显示名 → 键格式」用例与 `.mem-scope-key` 的 CSS 断言；摘要标签用例补 `custom:` 断言；全套 504 tests / 503 pass / 1 skipped。

## 0.25.10 — 作用域名字统一带类型前缀（`global:` / `project:` / `session:` / `custom:`）

- **背景**：作用域名此前是「裸名字」——项目显示成 cwd、会话显示成短 id、global 显示成「全局」、自定义作用域显示成它自己的名字。列表里几种作用域混在一起时看不出种类；尤其 `global:` 与 `custom:` 完全没有前缀可依，因为这两种 scope 的**键本身就不带前缀**（`global` 是个关键字，自定义就是裸名字）。
- **口径**：展示名一律 `<类型>:<名字>` —— `global:全局`、`project:D:\repositories\dsh-memory`、`session:session-1a2b3c4d`、`custom:handbook`。前缀由**类型**决定（`memory-local` 的 `scopeTypePrefix` / `scopeDisplayName`），不猜键的形状；别名与标题只替换冒号后面那一段：`project:<别名>`、`custom:<别名>`、`session:<标题>(session-1a2b3c4d)`。
- **覆盖范围**：`/status` 的 label（面板作用域下拉、记录卡作用域徽标、记忆树）、`/visibility` 与 `/grants` 的作用域标签、「记忆权限」浮窗的每一行（本会话那行现在是 `session:当前会话`）、审计页的会话筛选与锁定会话 pill、审批卡上的作用域 pill（精确键退到 `title`）、以及 `memory_save` / `memory_search` / `memory_list` / `memory_get` / `memory_scopes` 的工具输出（`memory_scopes` 目录里自定义作用域此前渲染成 `自定义「handbook」`，现在是 `custom:handbook`）。
- **保持不变**：注入摘要里的作用域分类标签仍是「全局 / 项目 / 会话」（那是紧凑分类而不是名字）；面向 Agent 的「记忆权限已更新」通知仍用**真实 scope 键**（Agent 要拿它当键用）。
- 测试：新增 `scopeTypePrefix` / `scopeDisplayName` 的四类型单测（global 与自定义的键没有前缀、别名与标题只换名字段）、客户端 helper 用例；`/status` 的四种 label 断言与浮窗「当前会话」断言改成带前缀；全套 503 tests / 502 pass / 1 skipped。

## 0.25.9 — 会话作用域的短 id 改成前 16 位（以前全显示成「会话 session-」）

- **问题**：真机会话 id 以 `session-` 开头，那正好是 8 个字符。以前展示会话作用域时取「id 前 8 位」，于是每个会话作用域都渲染成同一个「会话 session-」——用户无法区分是哪个会话，等于没给 id。
- **口径**：统一改成会话 id 的**前 16 位**，形如 `会话 session-1a2b3c4d`；有会话标题时是 `标题(session-1a2b3c4d)`。规则集中在 `memory-local` 的 `sessionShortId` / `sessionScopeLabel`，服务端与客户端同口径。
- **覆盖范围**（凡是显示会话作用域名字的地方）：`/status` 的 label（面板作用域下拉、记录卡与记忆树）、审计页的会话筛选选项与悬停提示、审计页锁定会话的 pill、以及 `memory_save` / `memory_search` / `memory_list` / `memory_get` / `memory_scopes` 的工具输出。
- **保持不变**：「记忆权限」浮窗里本会话那一行仍是「当前会话」（0.25.8），标签里的裸 scope 键仍留在 `title`；注入摘要里的 scope 分类标签仍是「会话」（那是分类不是名字）。
- 测试：新增 `sessionShortId` / `sessionScopeLabel` 的单测（含 `session-` 前缀的真实 id、两个会话必须不同名、异常输入不抛错）、`/status` 真实前缀 id 的回退标签用例、以及客户端 helper 用例；改写三个受口径影响的既有断言。全套 502 tests / 501 pass / 1 skipped。

## 0.25.8 — 记忆权限浮窗不再被「回到底部」按钮盖住；本会话作用域叫「当前会话」

- **层级修正（浮窗曾被「回到底部」圆钮压住）**：宿主会话在 active 阶段给输入框所在的 composer seat 上了 `position:sticky + z-index:7`，那是一个独立的层叠上下文；浮窗写在它里面，`position:fixed` 也只在那个上下文里比较层级，永远压不过兄弟层 z-index:8 的「回到底部」按钮。现在浮窗通过 `react-dom` 的 `createPortal` 挂到 `document.body`，直接参与根层叠上下文的排序；`z-index` 从 80 提到 900（会话里的浮动件都在 100 以内，宿主自己的对话框 / 提示层是 1000 起，所以压得过前者、盖不住后者）。拿不到 `react-dom` 的宿主退回原地渲染，功能一致。
- **点外面关闭仍然正确**：portal 之后浮窗不再长在按钮那棵树里，outside-click 判定补了浮窗自己的 ref，点浮窗内部（搜索框、勾选框、保存）不会被当成「点外面」。
- **本会话作用域改名「当前会话」**：作用域列表里 `session:<本会话 id>` 那一行不再显示会话标题 + 短 id（或「会话 1a2b3c4d」），统一显示「当前会话」——面板本来就是给这个会话设权限，用户不需要对号入座。**只改本会话那一条**：目录里别的会话的 scope（有记录就会被发现）仍按标题 / 短 id 显示。搜索也走显示名，输入「当前会话」能直接筛到这一行；原始 `session:<id>` 仍留在名称的 `title` 提示里。
- 测试：新增「浮窗 portal 到 document.body」与「本会话作用域显示为当前会话、别的会话照旧」两个用例，并断言浮窗 `z-index:900`（高于会话浮动件 8 / 100、低于宿主弹窗 1000）；改写两个受显示名与排序影响的既有断言。`source/memory-panel/test/*` 53/53 通过，全套 54 个文件里仅 `memory-local/test/multiprocess.test.ts` 因沙箱禁止 spawn 子进程失败（真机全权限可过）。

## 0.25.7 — 记忆权限里整张作用域卡片都能点选

- **卡片整体可点**：「记忆权限」浮窗的作用域列表里，以前只有 16px 的勾选框和名称文字能点，点计数或行内留白没反应。现在整张卡片都能点——点名称、记录数、留白等同点勾选框（选中 / 取消勾选），鼠标移到卡片上就是可点击形态。行内的【绑定】/【可读】/【可写】按钮与勾选框仍各管各的：按钮点击不会再把卡片切换第二次（事件冒泡被拦掉），勾选框也不会被切换两下。
- **配套样式**：卡片 `cursor:pointer` + `user-select:none`，拖动卡片不会误触勾选或选中文字。
- 测试：新增用例覆盖「点卡片空白处勾选 / 取消勾选」「点按钮冒泡上来不重复切换」「点勾选框或名称只切换一次」「点绑定按钮不改勾选」，并断言卡片的 `cursor` / `user-select`；`source/memory-panel/test/*` 全绿。

## 0.25.6 — 按钮数字实时跟着授权变；关浮窗即丢弃草稿

- **数字不再要「开一次浮窗」才对**：0.25.5 把输入框按钮的数字改成「可见范围 ∪ AI 授权」，但授权只在浮窗打开时按 3 秒轮询，浮窗关着 Agent 刚审批到的权限进不了这个数字（表现为「数字没有实时变化」，要手动打开面板才更新）。现在会话在就轮询（3 秒一次、`document.hidden` 时跳过），按钮数字与 `title` 随授权自己变；换会话时先清空上一个会话的授权快照，避免数字串台。
- **草稿不跨「关闭浮窗」**：点浮窗外面 / Esc / 再点按钮关掉时，取消勾选留下的「AI·待撤销」标记、`grantError` 与勾选草稿一律丢弃，重开只显示服务端真值（没保存就还原，不记住草稿）。之前 `pendingRevoke` 留在内存里，重开后 AI 行仍挂着「AI·待撤销」，与「没保存就该还原」不符。
- 测试：新增两个用例——浮窗从未打开时按钮数字也从 1 变 2（挂载即拉 `/grants`，授权到位后数字自己更新）；取消勾选标「AI·待撤销」后不保存直接关掉、重开时勾选与气泡回到真值且计数回到 2。`source/memory-panel/test/*` 全绿；全套 496 tests（`multiprocess` 需真实子进程，沙箱内 EPERM，全权限下 4/4 通过）。

## 0.25.5 — AI 授权行用自己的样式；按钮数字与「已选」都把授权算进去

- **视觉区分**：AI 授权勾上的行不再套用用户选中行的实心蓝底 + 蓝边 —— 行用虚线边框 + 中性底色（`.mem-scope-item.ai`），勾选框用虚线描边、透明底、蓝色对勾（`.mem-scope-check.on.ai .box`），一眼能看出「这条是 AI 申请来的」而不是你自己勾的。
- **计数口径**：输入框按钮上的数字改为「可见范围 ∪ AI 授权」的作用域数（`accessibleCount`），按钮 `title` 同步；弹窗头部「已选」也改成当前勾选数（含 AI 授权，标「待撤销」的不算）。上一版把 AI 授权排除在计数外，和实际可读作用域不一致。
- 测试：用例断言有 AI 授权时按钮数字为 2、已选为 2、AI 行带 `ai` class；新增 CSS 断言（虚线边框 / 中性底 / 描边勾选框）。全套 494 tests / 493 pass / 1 skipped。

## 0.25.4 — 授权撤销与列表重排都改到「保存」之后；已选计数只算可见范围

- **取消勾选只是草稿**：勾选 AI 授权的行后取消勾选，不再立刻调用 `POST /memory/api/grants`；改成标记「AI·待撤销」气泡，点「保存」时才先撤销授权、再保存可见范围。再勾回去会恢复原状。
- **保存后才重排**：列表的「已勾选在上」按**保存过的状态**排序，草稿勾选 / 取消勾选期间顺序不动，保存后（重开面板）才按新状态重排。
- **计数口径**：面板头部的「已选」只统计你自己勾选的可见范围（与输入框按钮的范围数字同口径），AI 授权不算进去；授权只以勾选 + 气泡体现。
- **取消全选**：把可撤销的授权标记为待撤销，不立即撤销；继承自父会话的授权给出提示。
- 测试：改写两个面板用例——取消勾选不触发 `/grants`、气泡变「AI·待撤销」、顺序与计数不变；点保存后才 `POST /grants` + `POST /visibility`，且重开后按新状态重排；全套 494 tests / 493 pass / 1 skipped。

## 0.25.3 — Agent 授权改用「勾选 + AI 气泡」呈现，取消勾选即撤销

- **授权结果 = 勾选**：作用域被 Agent 申请并审批通过后，该作用域直接显示为**已勾选**（即使它不在你设置的可见范围内），列表里同样排在已勾选分组。浮窗打开期间每 3 秒刷新授权，Agent 刚拿到的权限不用重开面板就能看到。
- **「AI」气泡**：授权来的作用域在名称右边挂一个「AI」气泡，`title` 写明只读 / 可写；继承自父会话的标「AI·继承」。
- **取消勾选 = 撤销**：用户取消该作用域的勾选时，面板调用 `POST /memory/api/grants` 撤销这条授权，勾选与气泡一起消失，Agent 下一次 pre-step 收到「记忆权限已更新」。「取消全选」会一并撤销可撤销的授权；继承的授权撤销不了，会明确提示到父会话操作。
- **目录里已不可见的作用域**仍保留一行（「目录中已不可见」），取消勾选即可撤销对应授权。
- **保留 0.25.2 的收敛**：仍没有独立的「Agent 授权」行与浮窗上方解释文本；勾选、`可读 / 可写`（自己勾选的作用域才可调）与授权气泡并列在同一行。
- 测试：新增用例断言授权行显示为勾选 + AI 气泡、title 含权限文案、授权行参与「已勾选在上」排序，取消勾选走 `POST /grants` 且气泡消失；全套 494 tests / 493 pass / 1 skipped。

## 0.25.2 — 记忆权限浮窗只留「勾选作用域 + 可读 / 可写」，列表按勾选与字母排序

- **移除 Agent 授权 UI**：「记忆权限」浮窗不再显示「Agent 授权：只读 / 可写」行，作用域行只剩勾选 + 【绑定】/【可读】/【可写】；继承标记、「到父会话撤销」与「目录中已不可见」的保留授权行一并去掉。
- **移除多余解释文本**：删掉浮窗上方「勾选作用域 +『可读 / 可写』= …；行内『Agent 授权』= …」那段说明。
- **列表排序**：已勾选的作用域排在列表上方、未勾选的排在下面，组内按名称字母排序（中英文走同一份 key，用 `localeCompare` + 数字比较）；勾选 / 取消勾选后立即重排。
- **客户端减负**：面板不再请求 / 轮询 `GET /memory/api/grants`，也不再提供撤销入口，相关状态、定时器与样式全部删除；服务端 `GET/POST /memory/api/grants`、`grants/<session>.json` 与审批授予逻辑保持不变，授权仍按会话（含子 Agent 继承）生效并注入告知。
- 测试：client 浮窗断言不再出现「Agent 授权」「范围外例外」等文本、不请求 `/grants`，作用域行仍有勾选框 + 绑定 / 可读 / 可写三个状态按钮；新增排序用例（勾选的在上一组、组内字母序、取消勾选后沉下去）。全套 493 tests / 492 pass / 1 skipped。

## 0.25.1 — Agent 授权不再单列，直接标在作用域行内

- **复用同一条作用域记录**：去掉「记忆权限」浮窗里独立的「Agent 会话授权」区块。同一作用域只有一条，Agent 授权直接显示在对应作用域行的下方（`Agent 授权：只读 / 可写` + `撤销`），与勾选、`可读 / 可写` 并列，不再出现同一条作用域两处显示。
- **明确区分两种权限**：勾选 + `可读 / 可写` = 用户为本会话设置的**可见范围**（保存后生效）；行内「Agent 授权」= Agent 主动申请、用户审批过的**范围外例外**（仅本会话、可单独撤销、不影响勾选）。浮窗提示同步说明这层区别。
- **撤销体验不变**：行内撤销仍走 `POST /memory/api/grants`，撤销后行内立即消失；继承自父会话的授权标「继承」「到父会话撤销」；目录中已不可见的作用域以一行「目录中已不可见」保留授权，仍可撤销。
- 服务端接口与数据格式不变（仍为 `GET/POST /memory/api/grants`、`grants/<session>.json`）。
- 测试：client 浮窗断言授权与可读 / 可写状态按钮在同一作用域行内、撤销后行内实时消失；全套 492 tests / 491 pass / 1 skipped。

## 0.25.0 — 记忆范围面板改名「记忆权限」：Agent 授权实时可见、可撤销、统一注入

- **改名**：输入框按钮、浮窗标题、`title` / `aria-label` 与注册 label 统一从「记忆范围」改为「记忆权限」。
- **面板实时显示 Agent 授权**：浮窗新增「Agent 会话授权」区块，列出本会话由 `memory_scopes request` 审批得到的授权（作用域 / 只读或可写 / 授予时间 / 是否继承）。新增 `GET /memory/api/grants?session=`；浮窗打开期间每 3 秒轮询，Agent 刚申请到的权限无需重开面板即可看到。
- **支持撤销**：新增 `POST /memory/api/grants { session, id }` → `provider.revokeGrant()`，撤销后列表实时刷新；继承自父会话的授权标「继承」且在本会话不可撤销，避免误伤父会话。重复撤销返回 `GRANT_NOT_FOUND`（404），不会对历史条目重复写审计。
- **统一权限变更注入**：provider 新增 `takePermissionNotice()`（沿 `parentSession` 链取走，附当前有效授权快照）；`memory_scopes request` 授予与面板撤销各记一条变更，注入半边用 `renderPermissionNotice()` 把「可见范围变化 + 本次授权变更 + 当前会话授权」合并成一条「【记忆权限已更新】」user 消息（含撤销后需重新申请的说明，只描述权限、不含记忆正文）。原来的「记忆可见域已更新」通知并入这条消息。
- 测试：provider 的 `sessionGrants` / `takePermissionNotice` / 撤销幂等与父链继承；面板 `/grants` GET/POST 与 inherited；client 浮窗授权区块、3 秒轮询与撤销请求载荷；注入文案与 pre-step 渲染。全套 492 tests / 491 pass / 1 skipped。

## 0.24.1 — 修复 memory_scopes 注册失败导致 memory_get 一起消失

- **现象**：升级到 0.24.0 后，模型侧看不到 `memory_scopes`，连原本正常的 `memory_get` 也变成 `unknown tool`；`memory_search` / `memory_list` / `memory_save` / `memory_forget` 仍在。
- **根因**：`memory_scopes` 的 `requests` 参数用了嵌套对象 schema。DSH `defineTool` 的 authoring DSL 要求对象类型必须显式写 `additionalProperties`（嵌套对象的 `required` 也不在允许关键字里），注册期抛错 → 整个 tool-memory apply 中断，排在 `memory_scopes` 后面的 `memory_get` 没有注册。
- **修复**：`action="request"` 改为扁平参数 `scopes: string[]` + `permissions: ["read"|"write"][]`（作用于本次所有 scopes），不再使用 `object` / `properties` 参数；provider 的内部请求结构不变。
- **回归守卫**：新增测试，禁止任何 `memory_*` 工具参数出现 `type:"object"` / `properties`，避免同类 schema 再次把后续工具注册带崩。
- 验证：484 tests / 483 pass / 1 skipped；`npm run verify` BUILD OK。

## 0.24.0 — 作用域目录与用途元数据；自定义作用域原子初始化

- **作用域元数据（`<storeDir>/scope-meta/<sha1(scope)>.json`）**：每个作用域可以带一句话用途，独立于记忆记录——删光记录、记录被 supersede / 过期都不会丢。旧作用域没有元数据时按「未填写用途」处理，不做迁移、不要求补齐。项目别名仍以 `scopes.json` 为准。
- **自定义作用域创建（Agent 路径）必须说明用途**：`memory_save` 新增可选 `scopeDescription` / `scopeRule`。Agent 首次写入一个不存在的自定义作用域时缺 `scopeDescription` → `SCOPE_DESCRIPTION_REQUIRED`；提供后在同一次调用里原子完成：元数据先写 `pending`、写入初始事实（带 `initial: true`）、可选写一条初始规则（`kind: rule`，也带 `initial`）、最后转 `ready`。中途失败保留 `pending`，下次保存继续完成。面板 / 导入等没有 agent 上下文的路径不受强制。
- **新工具 `memory_scopes`（本版仅 `action="list"`）**：返回作用域名字 / 用途 / 来源 / 当前可读可写状态；范围外条目不返回记录数、不返回任何正文。`includeOutOfScope: false` 只看范围内，`limit` 默认 50。
- **统一授权判定（D2）**：新增纯函数 `authorize(request, context)`（`source/memory-local/src/authorize.ts`），`discover / read / write / delete` 共用一套规则；provider 的 `visibilityFilterFor`、`isRecordVisible`、`isScopeReadable`、`isScopeWritable`、`assertOperable` 与目录工具全部改为走它，工具层通过 `accessEvaluator(agent)` 一次解析、逐条判定，不再自己解释 `absolute / normal / none`。工具层只在 `requestable=true` 时发起审批；`absolute`、显式 `read:false` / `write:false`、作用域类型关闭都不产生审批卡，并给模型真实原因（新增 `withheld.reason='scope-disabled'`）。
- **会话授权 + 主动申请（D3）**：
  - 新增独立存储 `grants/<session>.json`（每个会话一个文件、原子写），与 `visibility/<session>.json` 的策略分开：只读 / 可写独立、可撤销、带 `scopeGeneration`（作用域删除重建后旧授权自动失效）、子 Agent 沿 `parentSession` 链继承。
  - `memory_scopes` 新增 `action="request"`：按统一授权判定逐条筛，已允许 / 已有授权 / 不可申请（`absolute`、显式 read/write 关闭、作用域关闭）都不弹卡；只有普通限制下的范围外条目进入审批。
  - 审批卡新增 `mode="grant"`：按 scope + 权限逐条勾选，**默认只勾只读**，写权限必须用户主动勾选；批准后写入本会话 grants，工具返回 `granted / already-allowed / already-granted / not-requestable / denied / timeout` 等逐项状态。
  - 一次性访问仍走 `memory_*` 的隐式 `allowed-once` 审批，不塞进申请工具；`workspace` / `global` 长期授权留给后续版本。
- **绝对限制语义写死**：`absolute` 下范围外作用域**目录可见**（名字 / 用途），但正文永不可读、不可写、`canRequestRead/Write` 恒为 false——**没有任何审批放行路径**；普通限制下范围外条目才标记「可申请」。
- **initial 正文（D5）**：`normal / none` 下 `memory_scopes list` 会带上每个作用域的初始化记录正文（`initial: true`，最多 3 条、每条截到 800 字），Agent 不必先申请就能读到“这个作用域主要放什么”；`absolute` 下连初始正文也不返回（用途仍可见）。
- **审批审计（D6）**：新增 `<storeDir>/approvals.jsonl`，记录 `requested / approved / denied / timeout / granted / revoked`，只写 scope、权限、工具、会话与理由，**不写记忆正文**；provider 暴露 `approvalAuditList()` 与 `revokeGrant()`，面板与诊断可直接消费。作用域显式删除的生命周期留到后续版本（当前没有“删除作用域”操作，grant 已用 `scopeGeneration` 防止同名重建复活）。
- **`initial` 来源标记全链路**：`memory_get` 的 `fields` 新增 `initial`，导出 / 导入、`reviseRecord` 修正版都会保留；旧记录缺省 = 非初始，绝不当作公开或授权凭据。
- **测试**：作用域元数据生命周期、目录在 normal / absolute / `customEnabled=false` 下的行为、缺失用途拒绝、原子初始化的初始事实与规则、`initial` 的 get / 导出 / 导入、目录工具契约与渲染。全套通过。

## 0.23.1 — 默认作用域显示为已绑定；绑定保存后可恢复

- **修复「绑定后重开又变成未绑定」的观感与保存范围**：
  - 默认可见范围自带的 **会话 + 项目 + global** 现在由 provider 的 `defaultScopes()` 明确返回，面板把它们显示为「绑定已开」且不可取消（`defaultBound`），只有额外作用域才需要点「绑定」。这解决了「默认的那几个作用域本来就是默认可见，却显示成未绑定」的困惑。
  - 客户端保存时**只提交额外绑定**（`bound && !defaultBound && !session:`），不会把默认作用域或会话作用域写进 `bindings`；服务端仍拒绝会话作用域绑定。
  - `GET /memory/api/visibility` 新增 `defaultScopes` 与每个目录项的 `defaultBound`；`bindings` 仍是显式绑定的额外作用域。旧服务端没有 `defaultScopes` 时客户端按会话 / 项目 / global 兜底。
- **注意（本次「保存后又变未绑定」的根因）**：0.23.0 安装后，客户端 bundle 已更新（所以能看到绑定按钮），但宿主进程仍是 14:05 启动时加载的旧服务端代码，旧 `POST /visibility` 会忽略 `bindings`，只保存会话可见范围。**升级到 0.23.1 后需要重启一次 DSH**（或让插件管理器真正重载服务端），绑定才会落盘到 `<storeDir>/bindings/<hash>.json`；之后重开面板会从 `GET /visibility` 恢复。
- 测试：默认 / 额外绑定的服务端载荷、客户端按钮默认锁定、只提交额外绑定、`defaultScopes` 不包含额外绑定。全套通过。

## 0.23.0 — 修正版编辑与记录页筛选；作用域绑定 / 可读 / 可写状态

- **编辑记忆 = 新建修正版（不再原地修改）**：
  - 面板 `POST /memory/api/update` 改为调用 provider 的 `reviseRecord()`：新建一条记录、把 `supersedes` 指向旧记录，旧记录内容与元数据保持原样。
  - 内容、类型、标签、重要度、触发词、过期时间都按提交值写入新记录；内容为空 / 超长 / 命中凭据扫描时的行为与 `memory_save` 一致。
  - 返回 `{ record, superseded }`；`/records` 反查 `supersededBy`，旧记录仍可 `memory_get` / 面板历史查看，检索默认隐藏。
- **记录页「是否被修正」筛选**：默认「隐藏已修正」；可切到「显示全部」「只看已修正」。审计 / 审批跳转过来的目标记录即使被隐藏也会补一张卡并展开。
- **每个作用域的【绑定 / 可读 / 可写】状态按钮**：
  - **绑定**是工作区级：写入 `<storeDir>/bindings/<hash>.json`；同一工作区里没有显式覆盖的会话，默认范围额外包含已绑定作用域（`resolveReadScopes` / `visibilityPolicy` 同口径）。会话作用域不可绑定。
  - **可读 / 可写**是会话级、独立生效：`read:false` 的作用域不进入读取集合，搜索命中 / `memory_get` 返回 `withheld.reason='read-disabled'` 且不会发起审批；`write:false` 的保存 / 删除直接拒绝并返回 `SCOPE_READ_ONLY`。
  - 状态按钮与 `Scope visibility` 一起提交：`visibility.scopes[{ scope, read?, write? }]` + `bindings: string[]`；只落 `false`，旧文件 / 旧客户端默认都可读可写。
- **失败回复讲真实原因**：绝对限制下被挡住的读取 / 写入 / 删除不再伪装成「不存在」。
  - 读：`memory_search` / `memory_list` / `memory_get` 返回 `withheld.reason='absolute'`；被挡住的 id 不再进 `missing`，渲染层提示「绝对限制，不会发起审批」及调整方式。
  - 写 / 删：工具返回 `VISIBILITY_ABSOLUTE`（绝对限制）或 `SCOPE_READ_ONLY`（可写开关关闭）；普通限制的拒绝 / 超时 / 无法审批保持原有真实原因。
- **测试**：provider 的 read/write 开关、工作区绑定持久化与默认范围、`reviseRecord` 修正链、`/update` 旧记录保留、记录页筛选、状态按钮与 POST 载荷、绝对限制 `withheld` / 删除错误原因。全套通过（441 tests / 0 fail）。

## 0.22.3 — 审批卡高度与宿主同口径，矮窗口也给列表留空间

- 0.22.2 把详情行锁成 `flex:none` 后，矮窗口里 `max-height: min(--dsh-composer-text-max-height, 46vh)` 那层 `46vh` 会让头部占满高度、条目列表只剩十几像素（437px 高窗口实测 ~18px）。
- 审批卡 body 改为只受 `--dsh-composer-text-max-height` 约束（与宿主 `dsh-client-ui-approval` 同一口径），不再叠 `46vh`；同样窗口下列表恢复到 ~181px（headless Chrome 实测）。
- 测试：CSS 断言锁定 `max-height:var(--dsh-composer-text-max-height,…)` 且不再出现 `46vh`。

## 0.22.2 — 修复审批卡不显示 Agent 查询 / 说明

- **现象**：审批条目一多（例如 18 条）时，审批卡里只看到标题、提示和条目列表，`Agent 查询` 与 `Agent 说明` 两行完全消失。
- **根因**：`.mem-approval-command` / `.mem-approval-desc` 带 `overflow:auto`。在 flex 列布局里，非 `visible` 的 `overflow` 会把自动最小尺寸变成 0；条目列表的自然高度很大，把 `.mem-approval-body` 顶到 `max-height` 后，flex 按基准尺寸分配收缩量，这两行被压成 ~1px（headless Chrome 实测 1.06px / 1.02px）。
- **修复**：给 `.mem-approval-headline` / `-hint` / `-command` / `-desc` / `-bulk` 全部加 `flex:none`，只允许 `.mem-approval-list` 收缩并滚动。headless Chrome 实测修复后两行高度 20px / 19.4px。
- **测试**：CSS 回归断言锁定五行 `flex:none` 与列表 `min-height:0`；面板渲染用例照旧。全套通过。

## 0.22.1 — 审批卡可折叠、整行点击选中

- **审批卡可折叠**：strip 右侧新增「折叠 / 展开」按钮。折叠只收起详情（标题、说明、查询、条目列表），strip 与「拒绝 / 允许」动作行保留，折叠状态在 strip 上显示「已选 N/总数」，不必展开就能审批。切换会话或新审批进来时默认展开。
- **整行点击选中**：读审批的记忆条目整行可点 —— 点勾选框、记忆 ID 以外的任何位置都会切换该条选中状态，不需要精确点中小勾选框。点记忆 ID 仍是跳转面板「记录」页；勾选框与 ID 按钮都 `stopPropagation`，不会误触选中。条目 hover 有边框 / 底色反馈与「点击选择 / 取消」提示。
- **测试**：整行点选、折叠后详情隐藏但动作行可用、再次展开恢复。全套通过。

## 0.22.0 — 审批卡全选/取消全选、点 ID 跳面板记录页、工具新增 description

- **审批卡支持批量勾选**：逐条勾选之外新增「全选 / 取消全选」，并显示「已选 N / 总数」；全选后按钮仍是「允许一次」（提交时不带 `allowedIds`），取消全选后允许按钮禁用（要拒绝请点「拒绝」）。
- **点记忆 ID 跳面板**：审批卡里的记忆 ID 变成按钮，点击后打开记忆面板「记录」标签页、选中并滚动到该条、自动展开（复用 `dsh-memory:record-focus` 焦点总线；列表里没有该条时用审批载荷里的快照补一张卡）。写 / 删审批的合成条目不是真实记录，ID 保持纯文本。
- **工具新增 `description`（普通限制下必填）**：五个 `memory_*` 工具都新增 `description` 参数（一句话说明这次调用要做什么）。当本会话生效的「记忆范围」限制等级为**普通限制**（默认）时，省略或空白会被 `DESCRIPTION_REQUIRED` 拒绝；绝对限制 / 无限制下可省略。拿不到会话上下文的调用（老宿主 / 面板直调）不强制。
  - 审批弹窗展示 `Agent 说明：<description>`，与查询关键词一起给用户判断依据。
  - `requestOutOfScope` 的输入与 pending 视图新增 `description`；`/memory/api/approvals` 原样返回；系统提示策略段同步说明这条口径。
- **`memory_search` 去重 ID 单独成块**：上下文去重导致只回记忆 ID 时，这些裸 ID 与带摘要的条目之间空一行（不再看起来像上一条的续行）；末尾仍保留「摘要因上下文去重被省略」提示。
- **测试**：审批卡全选/取消全选、description 展示与 ID 跳转焦点；普通限制下缺 `description` 拒绝 / 提供后随审批载荷传递；绝对限制 / 无限制不强制；去重 ID 与摘要条目之间的空行。全套通过。

## 0.21.0 — 审批卡进会话内、逐条允许；memory_search / memory_list 上下文去重

- **范围外审批卡重做（行为 + 样式对齐系统权限审批弹窗）**：
  - 注册位置从 `shell.overlay`（全局 fixed 浮层）改为 `conversation.input.dock`（会话作用域的输入框上方）。审批**只在发起它的那个会话里显示**：切到别的会话看不到，也不会盖住设置页 / 别的会话；组件按标准 `sessionId` prop 轮询 `/memory/api/approvals?session=…`。
  - 版式照抄宿主 `dsh-client-ui-approval` 的审批卡：警告色 strip（「等待审批」+ 工具名）、`mem-approval-body` 标题 / 查询语句、右对齐的「拒绝 / 允许」动作行；卡片宽度、圆角、底色、阴影、strip 配色都使用与系统审批卡同一批主题 token（`state-warn-secondary` / `state-warn-tertiary` / `dsw-radius-xl` / `specific-input-major` / `dsw-shadow-lv2`，缺变量时带同色回退）。Enter = 允许、Esc = 拒绝（焦点在卡片内）。
  - **逐条允许**：读审批默认全选，可以取消其中一条或多条，按钮变成「允许选中的 N 条」；全选时仍是「允许一次」。工具侧按 `{ outcome: 'allowed-once', allowedIds }` 只放行勾选的 id，其余条目计入 `withheld: { count, reason: 'partial' }` 并渲染真实原因；写 / 删审批是单条，不显示勾选框。
  - provider：`requestOutOfScope()` 返回 `{ outcome, allowedIds? }`（老的字符串返回仍兼容）；`answerVisibilityApproval(id, outcome, allowedIds?)` 会丢弃不属于本次请求的 id；全选退化为不带 `allowedIds`（= 全部允许，包括超过浮层展示上限的条目）；空勾选按拒绝处理。面板 `POST /memory/api/approvals` 接受 `allowedIds`，非数组报 `APPROVAL_IDS_INVALID`。
- **memory_search / memory_list 的上下文去重**：
  - 注入半边的会话去重状态新增 `summary_injected`（`memory_search` 返回摘要 / `memory_list` 返回正文分别记 `summary_injected` / `content_injected`），持久化状态 code = 3；`markHint` 不再把摘要 / 正文降级成标签。
  - 注入半边新增 `memoryContextDedup` 服务（`ctx.provide`）：`seen` / `markSummary` / `markContent`。工具半边在**每次执行时**惰性 `ctx.get`（不在 apply 里取样），拿不到就自然退化为不去重。
  - 规则：同一条记忆、同一 `updatedAt` 版本已经以摘要或正文进入过上下文 → `memory_search` / `memory_list` 只回记忆 ID；内容更新（版本变化）→ 照常返回摘要 / 正文并记住新版本。
  - 返回文本在去重发生时追加固定提示：「本次请求部分记忆摘要因上下文去重机制被省略，若要获取完整内容请使用 memory_get」。`memory_get` 不去重（显式取正文）。系统提示策略段同步说明这条口径。
- **测试**：InjectionState 的 summary/seen/降级保护；工具层 search/list 的二次去重、版本更新重新返回、逐条允许与 `partial`；面板 `allowedIds`（部分 / 全选 / 空）；客户端审批卡按会话过滤 + 逐条勾选 + 提交 `allowedIds` + 样式 token 断言。全套 429 通过 / 1 跳过。

## 0.20.0 — 写入护栏、真实失败原因、默认记忆范围、按钮边框表达限制等级

- **默认记忆范围（新会话）**：以前没有显式覆盖 = 完全不限制；现在没有显式覆盖时按默认设置生效：**当前会话 + 当前项目 + global** 三个作用域 + **普通限制**。`visibilityPolicy()` 因此永远返回一份策略，并带 `source: 'explicit' | 'inherited' | 'default'`。
  - 默认策略下普通检索只搜这三个作用域，不会每次都弹审批；显式 `scope:'all'` 或 `memory_get` 命中范围外记录时才发起审批。
  - `visibleScopes()` 语义不变（只代表**显式**覆盖），注入半边的 `inject.extraScopes` / fork 父会话召回不受默认策略影响。
- **写入护栏（可见范围 = 可操作范围）**：`memory_save` / `memory_forget` 与读取共用同一份可见域。
  - `absolute`：范围外写入报「作用域 … 不存在或不可写」，范围外 id 删除按「不存在」处理，范围外按 query 删除静默无匹配 —— 都不暴露可见域配置。
  - `normal`：范围外写入 / 删除先向用户发一次审批（浮层区分读 / 写 / 删）；拒绝、超时、无法审批各自返回真实原因（`VISIBILITY_REJECTED` / `VISIBILITY_TIMEOUT` / `VISIBILITY_UNAVAILABLE`）。
  - `none`：不限制。没有会话上下文的调用（老宿主 / 无 `exec`）不启用护栏。
  - provider 层同样守一道：有 `agent` 且未审批时 `save` 直接拒绝（`SCOPE_NOT_WRITABLE` / `VISIBILITY_APPROVAL_REQUIRED`）；面板写入不带 agent，仍是用户本人的操作。
- **失败信息讲真实原因**：工具结果里的 `withheld` 改为 `{ count, reason: 'rejected' | 'timeout' | 'unavailable' }`，渲染层把原因写进模型可见文本（「用户拒绝了本次访问」「审批在 5 分钟内没有得到答复」「当前环境无法发起审批」）。
  - `absolute` 不再产生 `withheld`，也不再把显式询问范围外 scope 变成 `SCOPE_NOT_VISIBLE` 报错 —— 一律视为不存在。
  - 审批超时与用户主动拒绝已区分：provider 的超时返回 `'timeout'`（以前和拒绝一样）。
- **记忆范围按钮**：数字 = 生效作用域数量；边框样式 = 限制等级：**绝对限制 = 橙黄（`state-warn-primary`）实线**、**普通限制 = 蓝色（`state-business-primary`）实线**、**无限制 = 灰色虚线**；`title` 里写明「已设置 / 使用默认 / 继承父会话 + 数量 + 等级」。
- **审批浮层**：区分读取 / 写入 / 删除三种动作（标题、说明文案），写入审批直接展示将被写入的内容。
- **可见域通知**：恢复默认的注入文案改成「默认 = 会话 + 项目 + global + 普通限制」，并说明写入 / 删除也受同一份可见域约束。
- 测试：默认策略与默认检索不弹审批、显式 all 的审批 / 拒绝 / 超时、写入与删除护栏（三档 × 工具层与 provider 层）、`withheld` 渲染文案、按钮三档边框与数字。

## 0.19.2 — 深色模式下勾选框 / 保存按钮配色修正，浮窗再收紧

- **根因**：宿主深色主题里 `--dsw-alias-brand-primary` 是近白色；0.19.1 把它当填充色，导致选中的勾选框变成白块（勾不可见）、保存按钮变成白底白字。
- **修正**：勾选框选中态、保存按钮、限制等级选中态改用 `--dsw-alias-state-business-primary`（亮色 #4176e6 / 暗色 #7aaaff）；勾/按钮文字用可翻转的 `--dsw-alias-label-primary-foreground`（亮色白、暗色深），两种主题下都有足够对比度。
- 未选中勾选框：底色用 `label-primary` 5% 的轻填充，边框用 `label-secondary` 52% 混 `border-l1`，深色下不再是几乎看不见的空框。
- 选中行 / 等级卡的边框与底色也统一成 business-primary 的淡色，避免深色主题里出现白色描边。
- **高度收紧**：滚动列表 `max-height` 从 `min(300px,40vh)` 降到 `min(220px,32vh)`；浮窗整体从 `min(600px,80vh)` 降到 `min(520px,72vh)`，padding 14→12。
- 测试：CSS 断言锁定 business-primary + primary-foreground 的组合与新的高度上限；用 headless Chrome 在深色 token 下渲染确认勾选框、保存按钮、等级卡的对比度。
- 重新构建并发布；0.19.1 的结构与行为不变。

## 0.19.1 — 记忆范围按钮常驻数字、默认范围预选、取消类型限制、深色模式与阴影收敛

- **按钮只显示数字**：去掉「记忆可见域」文字，保存/继承后只显示当前生效的作用域数量；有显式覆盖时仍然高亮，完整说明放在 `title` 里。
- **打开会话就加载**：按钮挂载时（以及 `sessionId` 变化时）就请求 `GET /memory/api/visibility`，不再需要先点一次按钮才知道这个会话的范围。
- **默认范围预选**：没有显式覆盖时，面板按服务端返回的 `defaults`（会话 + 项目 + global）预选；服务端目录里缺这些 scope 时客户端会自己补齐，不会再出现「一打开什么都没选」。
- **取消记忆类型限制**：移除浮窗里的类型 chips；`POST /visibility` 不再写入 `kinds`，provider 在规范化 / 读取旧配置时也忽略 `kinds`。0.19.0 的 v2 文件仍可读，只是类型白名单不再生效；同一作用域下所有类型都可读。
- **深色模式**：浮窗、等级按钮、勾选框、类型说明、审批卡的背景 / 边框 / 文字全部走宿主主题 token；去掉只在浅色下协调的白色内阴影，深色主题下对比度正常。
- **阴影收敛**：浮窗与审批卡的投影从 `0 22px 60px` 级别收紧为 `0 10px 26~28px`，去掉明显的大面积阴影；面板宽度从 360 收到 340。
- **测试**：按钮挂载即加载、只显示数字、默认范围预选（含服务端目录缺失时的补齐）、保存只带 scope、后端忽略 kinds、类型限制取消后的 search/get 行为、旧配置兼容。

## 0.19.0 — 记忆可见域 2.0：按类型收窄 + 三档限制 + 范围外审批 + 浮窗重做

- **可见域从「作用域白名单」升级为「作用域 × 记忆类型 × 限制等级」**：每个作用域可以只允许部分 `kind`（例如 `global` 仅 `rule`、当前项目仅 `fact`）；限制等级三档：
  - `absolute` 绝对限制：范围外一律查不到，工具内部命中也不返回；
  - `normal` 普通限制（新默认）：范围外命中时由工具向用户发起一次审批；
  - `none` 无限制：不做范围过滤（选择保留，供下次切换）。
- **会话级持久化保持并升级**：`<storeDir>/visibility/<session>.json` 改为 v2（`scopes: [{ scope, kinds? }] + level`）；0.18 的 v1 文件按「绝对限制 + 全部类型」读取，升级不放开旧范围。「恢复默认」删除文件。
- **范围外访问审批**：
  - `memory_search` / `memory_list` / `memory_get` 在普通限制下把范围外命中交给用户审批；工具等待期间会在界面底部显示审批浮窗（查询关键词、工具名、范围外记忆摘要）。
  - 浮窗里的记忆 ID 悬浮 350ms 显示完整内容浮窗（复用审计详情的 `.audit-tip` 行为与样式）；点击 ID 跳到「记录」页并展开卡片。
  - 「拒绝 / 允许一次」二选一；允许一次只对本次调用生效；拒绝或 5 分钟超时按拒绝处理；调用被中止时立即释放，不留下悬浮的待审批。
  - 工具结果新增 `withheld: { count, reason }`（不泄露正文），让模型知道有命中被可见域挡住。
- **可见域变更注入上下文**：面板保存后，下一次 `agent/pre-step` 以 user 消息注入「记忆可见域已更新」，列出作用域 / 类型 / 限制等级与后续行为要求；子 Agent 也会收到父会话的变更。
- **注入侧按类型收窄**：摘要、每轮召回、硬性规则、流程索引都按可见域的类型白名单过滤，避免「只允许 global 的 rule」之后又从别的类型召回正文。
- **浮窗面板 UI 重做**：
  - 按钮在保存过范围后显示「记忆可见域 n」；
  - 毛玻璃背景（半透明 + `backdrop-filter`，不支持时退回实心底），不再透出底下的输入框；
  - 自定义勾选框与类型 chips（不再使用原生 checkbox）；
  - 作用域搜索、全选 / 取消全选；列表最大高度 `min(300px, 40vh)`，超出在浮窗内滚动；
  - 「恢复默认」与「保存」按钮重新设计（次级描边 / 品牌渐变主按钮），并保留三档限制等级的说明文字。
- **面板 API**：`GET/POST /memory/api/visibility` 返回/接受 v2 结构（同时兼容 0.18 的 `{ scopes: string[] }`）；新增 `GET /memory/api/approvals?session=` 与 `POST /memory/api/approvals { id, outcome }`；`GET /visibility` 额外返回每个作用域的类型统计与已知类型目录。
- 测试：v1→v2 兼容、按类型过滤（search / list / get / 注入）、三档限制（绝对 / 普通审批 / 无限制）、审批队列与回答幂等、可见域变更通知、浮窗按钮渲染与保存请求、审批浮层注册。

## 0.18.0 — 会话级「记忆可见范围」+ 规则注入带 ID / 摘要说明

- **输入框新增「记忆范围」按钮**：挂在宿主 `conversation.input.right` 槽（会话输入框工具行右侧），点开按当前会话列出可选作用域（当前会话 / 当前项目 / global / 自定义），勾选后立即生效。有覆盖时按钮显示「记忆 N」并高亮。
- **可见范围是会话级白名单**：本会话的 Agent 及其子 Agent 只检索、只注入、只 `memory_get` 勾选范围内的记忆。
  - `memory_search` / `memory_list` 的默认集合与 `scope:'all'` 都收窄到白名单；显式询问范围外的 scope 返回 `SCOPE_NOT_VISIBLE`。
  - `memory_get` 按 id 取正文时也会过滤：范围外记录的正文不会被取出（`missing` 里照常报告）。
  - 召回 / 摘要 / 规则 / 流程索引 / 行为召回都走同一份 `resolveReadScopes`，不需要分别改。
  - 显式可见范围设置后，`inject.extraScopes` 与 fork 父会话都不再撑大读取集合；空数组保持为空。
- **子 Agent 继承**：子 Agent 的 session scope 继续映射到父会话；可见范围沿真实会话 id + `parentSession` 链向上查找，根会话设置一次即可覆盖整棵子 Agent 树。子 Agent 自己再设置只影响它自己。
- **持久化**：覆盖按会话写到 `<storeDir>/visibility/<session>.json`（临时文件 + rename），与记忆数据同目录；没有文件 = 使用默认三路集合。「恢复默认」删除文件。
- **面板 API**：新增 `GET /memory/api/visibility?session=<id>` 与 `POST /memory/api/visibility { session, scopes: string[] | null }`，返回自己的覆盖 / 实际生效集合 / 是否继承 / 可勾选目录；`scopes` 必须是具体作用域键，空数组与 `all` / 裸 `project` / 裸 `session` 会被拒绝。
- **硬性规则带 ID 并标注摘要**：系统提示「硬性规则」段与新规则增量块每行改为 ``- `<8位id>` <正文摘要>``；段头明确说明注入的是摘要，需要完整规则时用 `memory_get` 按 ID 取全文。规则去重仍按整行比对，格式变更会在旧会话触发一次全量提醒（带上了 ID，属于预期的一次性迁移）。
- 测试：provider 覆盖解析 / 子 Agent 链式继承 / scope 开关过滤 / 落盘重读、工具层白名单（search / list / get / all / 显式 scope）、面板 GET/POST /visibility、输入框按钮渲染与保存请求、规则行格式与段头文案、注入范围不被 extraScopes 撑大。

## 0.17.1 — memory_save 成功即把这条记忆记为「正文已注入」

- **现象**：在同一个会话里 `memory_save` 成功后，下一轮（或同一轮后续步骤）的召回会把刚保存的那条记忆再注入一遍，然后再被会话级去重标记。实况样本：某会话 turn 1 末尾保存一条发布记录，turn 2 第一步的召回又把它作为「相关记忆」塞回上下文，之后同一条再也不出现。
- **根因**：0.16.1 只把 `memory_get` 取正文记成 `content_injected`；`memory_save` 的正文其实也进了上下文 —— 写入语句就是模型产出的 `tool/call` 参数 —— 但保存路径没有写会话注入状态，于是下一次召回把它当成「还没注入过的新记忆」。
- **修复**：`session/event` 里跟踪 `memory_save` 的 `callId`；`tool/result` 成功、且能从结果里解析出记录 id 时（`getByIds` 再校验存在性），把该记录按 `updatedAt` 记为 `content_injected`。
  - 只按 UUID 形态解析记录 id，不依赖结果文案，本地化 / 措辞改动不会让去重失效。
  - 保存失败 / 被拒绝不标记；记录之后被更新（`updatedAt` 变化）仍会重新评估并重新注入。
  - 去重标记独立于 `autoRecall` 开关，和 `memory_get` 的口径一致；compaction 时随会话状态一起清空。
- **审计**：保存成功时写一条 `kind=lifecycle / stage=content_pinned / reasonCode=saved_in_context` 事件（带 `operationId` = 这次 save 的 callId、`selected.contentIds`），面板按记忆 id 能查到「它为什么后面被去重跳过」。
- 回归测试：结果解析（保存 / 去重命中 / 非中文文案 / 无 id）、成功后下一次召回被去重且审计可见、保存失败不标记、版本变化重新注入、去重命中同样标记。

## 0.17.0 — 会话去重状态持久化到工作区 `.dsh/dsh-memory`

- **状态现在可以跨插件重载 / 宿主重启恢复**：`InjectionState` 可按会话挂一个持久化 store，首次接触会话时读一次盘，之后写入由 store 合并。
- **位置**：`<会话工作区>/.dsh/dsh-memory/sessions/<session>.jsonl`。只存记录 id、状态、版本（`updatedAt`）和时间戳；**不存正文，也不存查询**（避免把凭据写进状态文件）。
- **运行效率**：JSONL 增量日志 + 默认 250ms 合并窗口，一次召回/摘要的多次标记只 append 一行；写延迟与状态大小无关。轮末与插件卸载会强制 flush。
- **存储效率**：行数 / 字节超过阈值时 compact 成一行快照，用临时文件 + rename 原子替换；每个工作区默认保留 30 天、最多 1000 个会话文件，首次接触该工作区时清理一次。
- **容错**：目录不可写、文件损坏、写盘失败都只退化为内存去重并告警一次，绝不阻断注入链路；`compaction` 清空状态时同步删掉对应文件。
- **接线**：`session/event` 与 `agent/pre-step` 都会在第一次拿到 `header.cwd` 时挂载 store；拿不到工作区时保持纯内存。配置项 `sessionState.{enabled,dir,debounceMs,maxAgeDays,maxFiles}` 可覆盖，默认开启并写到工作区。
- 回归测试：JSONL 往返、合并写一行、阈值 compact、evict 同步、remove/坏行容错、30 天清理、异常 sessionId 安全文件名；以及 `apply` 层“重载后仍去重、记录更新后重新注入”的端到端用例。

## 0.16.2 — memory_get 去重的审计与端到端覆盖

- **补审计缺口**：所有候选都被会话级去重时，`renderRecallBlock` 返回 `null`，`dedupIds` 没有写进结果，审计只能看到 `dedupSkipped` 数量、看不到具体跳过了哪些 id。现在 `dedupIds` 在“全部去重”和“预算省略”路径上也会返回。
- **端到端测试**：新增真实 `session/event` 链路测试（`tool/call` → `tool/result` → `injectionState` → 下一次 pre-step）：
  - `memory_get` 取正文后，下一次普通召回不再追加同一条消息，审计能列出被去重的 id；
  - 记录 `updatedAt` 变化后，下一次召回重新注入新版本；
  - 只取 `summary` 时不算正文，仍可通过召回补全文；
  - 自动召回关闭时去重标记仍然生效。
- 语义保持不变：`memory_get` 默认和显式 `fields: ["content"]` 都显示完整正文；只有正文进入上下文才记为 `content_injected`。

## 0.16.1 — memory_get 取正文也参与会话级去重

- **补上去重缺口**：0.16.0 把正文入口从 `memory_search` 移到 `memory_get` 后，工具读到的正文没有记进会话注入状态，后续普通召回 / 摘要 / 自动召回仍可能把同一条记忆再塞一遍。
- 现在 `memory_get` 的 `tool/result` 会被解析：`fields` 省略或包含 `content` 时，把结果里的记录 id 记为 `content_injected`（按 `updatedAt` 版本去重）。只取 `summary` / `tags` / 元数据时不标记，正文仍可被召回。
- 去重标记独立于「自动召回」开关：即使行为信号召回关闭，普通每轮召回也会跳过已取过正文的记录。
- 解析同时兼容渲染文本（`[id]` 行首）和结构化 JSON（`records[].id`）；正文里普通的方括号文本不会被误认成 id，最终还会用 `getByIds` 校验一次。
- 回归测试：`fields` 是否含 content 的判定、文本/JSON 两种结果解析、写入 `content_injected` 后同会话召回被去重、版本变化允许重注入、另一会话不受影响。

## 0.16.0 — memory_search 只回印象，memory_get 按字段取

- **`memory_search` 不再返回正文**：每条结果只给 8 位 id、作用域、类型、标签和一段短摘要（默认 160 字），避免一次检索把整篇记忆塞进上下文。摘要长度可用 `summaryChars` 调整（20~2000）。返回结构从 `content` 改为 `summary`，正文统一走 `memory_get`。
- **`memory_get` 新增 `fields`**：可选择性地取 `content` / `summary` / `scope` / `kind` / `tags` / `importance` / `createdAt` / `updatedAt` / `expiresAt` / `triggers` / `supersedes`。省略时保持旧视图（`content + scope + kind + tags`）；`id` 始终返回。未知字段明确报 `FIELDS_INVALID`，空列表报 `FIELDS_EMPTY`。`summary` 支持 `summaryChars`（默认 160，20~2000）。
- 渲染逻辑抽到不依赖宿主的 `tool-memory/src/render.ts`：检索一行一条、取记录时按 fields 拼元数据，只取元数据时不输出正文行；单测直接断言模型看到的文字。
- 提示文案同步：系统提示的「记忆使用策略」、会话摘要页脚、旧式召回头部都改为“先 `memory_search` 定位、再 `memory_get` 取正文”，不再让模型去 `memory_search` 里找原文。
- 回归测试：搜索不带正文、摘要截断与上下界；`fields` 的选择性取用 / 逗号字符串 / 未知字段 / 空列表 / missing；默认视图不变；搜索与取记录的文本渲染格式。

## 0.15.2 — 导出 / 导入保留流程触发词与状态过期时间

- 0.15.0 / 0.15.1 新增的 `triggers` 与 `expiredAt` 之前没有进入 `exportAll`，导出再导入会把流程触发词丢掉、把状态记忆重新当成新状态（TTL 重算）。现在两者都随纯文本导出往返；`expiredAt` 导入时作为绝对时间写回，不再重算 TTL。
- 回归测试：状态记录的 `expiredAt` 与流程的 `triggers` 导出 → 导入到另一个 store 后逐字段一致。

## 0.15.1 — 流程索引：procedure 目录进入系统提示

0.15.0 的流程记忆只能等模型主动 `memory_search`。这一版把「这个工作区有哪些流程」提前放进系统提示，
但仍不复制正文：

- 新增 `kind=procedure` 的**触发词** `triggers`（工具名 / 关键词 / 路径；缺省用 `tags`），`memory_save` 与面板新建 / 编辑都可写。
- 系统提示新增 `memory:procedures` 段：当前工作区的流程总是可见；其他作用域的流程必须命中
  本轮用户消息、本会话最近用过的工具名或当前项目路径。每行只写 `id · 触发词 → 标题`，
  模型需要细节时用 `memory_get` 取全文。
- 条数（默认 10）与 token 预算（默认 500）可调；没有命中项时不注入；退役 / 过期流程不出现。
- 面板设置新增「流程索引」开关；记录详情展示触发词。
- 回归测试：工作区流程无条件出现、全局流程按 query/tool 触发、无关流程不出现；条数 / 预算 / 空结果；退役与过期过滤；系统提示 section 与 pre-step 的查询上下文连通。

## 0.15.0 — 去重与时效：退役记录默认隐藏、规则不进摘要、信号每轮一次、状态记忆

这一版先解决评审里最扎眼的两件事：**旧结论仍在注入**和**同一批记忆从多个通道重复进入上下文**。

- **退役记录默认隐藏**：被 `supersedes` 指向的旧记录不再进入 `memory_search`、`memory_list`、摘要、规则段和自动召回。检索层直接过滤，而不是只靠分数降权。
  - `memory_search` 新增 `includeSuperseded`（默认 `false`）；历史核对时显式打开。
  - `memory_get(id)` 与面板「记录 / 记忆树」仍能查看旧版本，数据不删除。
  - 面板的语义检索按历史浏览器处理，内部允许返回退役与过期记录。
- **摘要与规则跨通道去重**：摘要现在排除 `kind=rule`（规则已经常驻系统提示），并把每条被排除记录归入 `rule` 统计；规则段和规则增量实际渲染的 id + 版本会写进会话注入状态，后续 `recall` 不会再重复注入同一条规则。
- **行为信号降噪**：同一轮最多触发一次 signal 驱动召回；同 tag / 同 query 的重复信号只落一条 `signal_dropped` 审计，不再重复检索。工具失败信号与 0.14.7 的「必须有 description、`memory_*` 除外」规则保持不变。
- **新增 `kind=state`（状态记忆）**：
  - 写入时默认 7 天 TTL（`memory_save` 可传 `ttlMs` / `expiresAt`，显式 `expiresAt` 优先；设置项 `state.ttlMs` 可改默认值）。
  - 过期后默认从检索 / 摘要 / 召回 / 列表隐藏，但**不自动删除**；`memory_get` 和面板仍可取到正文。
  - 注入与摘要行带「状态，使用前验证」前缀，避免把临时状态当成持久事实。
  - 面板新建 / 编辑支持 `state` 与有效期，记录卡与详情显示「已过期」和剩余时间。
- 回归测试：默认检索不含退役/过期记录、`includeSuperseded` 可取历史；摘要不含规则；同轮第二个信号不检索；规则正文不会在 recall 里重复；状态过期隐藏但 `getByIds` 可取。

## 0.14.7 — memory_search / 无 description 的工具不再触发自动召回

- **根因**：`tool/call` 的高风险召回信号不看 `description` 是否存在，直接把工具名 + 参数拼进匹配文本。`memory_search` 的 `query` 一旦含标签（包括默认的记忆标签），就会排队一次 `before_high_risk_tool` 信号；下一步强制召回，和已经注入的摘要/正文重复。
- **修复**：只有带非空 `description` 的工具调用才允许触发高风险召回；`memory_*` 工具一律跳过（它本身就在读记忆）。工具失败信号保持原行为，不受此限制。
- 记忆工具调用仍保留一条 `stage: tool_call` 的审计锚点，只用于轨迹关联，**不会排队召回**。
- 回归测试：`memory_search`、无 `description` 的 `write` / `ops_bash` 都不产生 `signal_queued`；`memory_search` 的轨迹锚点仍在。

## 0.14.6 — 审计记忆 ID 跳转后自动展开并滚到目标记录

- **现象**：在审计详情里点某个记忆 ID，会切到记录页，但目标记录没有展开，看起来像没跳成功。
- **原因**：`openRecord` 只设置了 `focusRecord`，没有把目标记录滚进可视区；目标记录如果不在当前筛选/已加载结果里，列表里甚至没有这张卡，自然也无法展开。
- **修复**：`RecordCard` 在 `focus` 时先展开，再用 `scrollIntoView({block:'center'})` 把卡片滚到视口中央；`openRecord` 同时接收记录对象，目标不在当前列表时把它补到列表最前面，保证跳过去一定能看到并展开。
- 回归测试：带 `focus` 的记录卡自动展开。

## 0.14.5 — 修复记忆面板审计「在轨迹中定位」不生效

- **根因**：主面板把 `jumpAuditEntryToTrajectory`（签名是 `(entry) => Promise`）当成 `openTrajectory(focus)` 回调传给 `AuditTab`。按钮把 `callId` 字符串传进去，`jumpAuditEntryToTrajectory` 读不到 `entry.sessionId`，直接按 `no_session` 返回，实际什么都没发生；UI 还误报“已定位到轨迹”。
- **修复**：主面板不再传 `openTrajectory`，`AuditTab` 走模块内的 `jumpAuditEntryToTrajectory(selected)`：先 `openSession`，等 per-session store 可用后 `openView('trajectory', callId)`，Trajectory 会选中该记录并自动打开右侧详情面板。会话内「记忆」视图仍走 `openView` 回调，回调现在返回 `{opened, focused}`，提示文案按真实结果展示。
- 回归测试：主面板路径断言 `openSession('s1')` + `openView('trajectory','call-9')`。

## 0.14.4 — 轨迹行图标同时按 composer 上沿裁剪

- **根因**：0.14.3 只用 `_tablePane` 的底边做下界。Trajectory 的表格会一直延伸到浮动 composer 后面，`_tablePane` 的底边在 composer 下方；行滚到底部、被 composer 遮住时，fixed 图标仍在表格底边以内，所以继续显示。
- **修复**：可见区域下界取 `min(tablePane.bottom, composerSeat.top)`（composer 隐藏/高度为 0 时退回 tablePane 底边）；行不完全落在上下界内就不渲染标记。选中行徽标同样裁剪。
- 回归测试：表头上方的 call-3、composer 后面的 call-4 即使有审计也不标记；完全可见的 call-1 正常标记。

## 0.14.3 — 轨迹行图标按滚动容器裁剪

- **根因**：行左侧的年轮图标是 `shell.overlay` 里的 `position:fixed` 元素，不受轨迹表格 `overflow` 裁剪。行滚到表头/工具栏上方后，它的 `getBoundingClientRect()` 仍可能落在浏览器视口内，图标就留在原地，看起来“超出范围还显示”。
- **修复**：用 `row.closest('[class*="_tablePane"]')` 的上下边界，再扣掉 sticky 表头（`thead.getBoundingClientRect().bottom`）作为可见界；行不完全落在界内就不渲染标记。选中行的「记忆 N」徽标同样做这个裁剪。
- 回归测试：表头上方的 call-3 即使有审计也不标记；完全可见的 call-1 正常标记。

## 0.14.2 — 修复轨迹 callId 解析，审计页签不再全空；行内有审计图标

- **根因**：Trajectory 把 `trajectoryVirtualRecordKey()` 的结果写入 `data-trajectory-row-key`，而该函数会先 `encodeURIComponent`，DOM 上实际是 `tool%00call%00<callId>`。旧解析按原始 `\0call\0` 分隔符找，永远拿不到 callId，详情页签就用空锚点查询，所以无论点哪条记录都没有审计内容；行徽标也因此从不出现。现在先 `decodeURIComponent` 再解析，并剥掉 `\0summary\0<kind>` 后缀；未编码的旧格式也继续兼容。
- **轨迹行图标**：有记忆审计的调用行左侧显示产品年轮线条图标（12px、`fill:none`、1.3 描边、跟随 currentColor），点击直接打开该调用的记忆审计；没有审计的行不显示。图标用 `shell.overlay` 固定定位，不插轨迹表格 DOM。
- 回归测试：编码 key / 未编码 key / collapsed summary 后缀；详情页签能拿到 call-1；行标记只命中 call-1、不命中 call-2。

## 0.14.1 — 移除头部入口，记忆视图内滚，轨迹详情加审计页签

- **移除会话头部的「记忆审计」按钮**：入口收敛到会话内的「记忆」视图和轨迹详情页签，不再占用标题行。
- **记忆视图不再撑高外层**：视图声明 `data-conversation-composer-overlay`，与 Trajectory 用同一套壳层机制把 viewArea 压成固定高度；审计列表在自己的滚动容器里滚动，外层会话界面不需要跟着滚。底部为浮动 composer 预留高度。
- **轨迹详情新增「记忆审计」页签**：Trajectory 没有页签级 slot，所以页签按钮和面板放在 `shell.overlay` 里，用 fixed 定位贴着右侧详情面板（页签行预留 96px，不改 React 管理的 DOM）。点击后展示该记录的 callId 对应审计事件，底部按钮跳到本会话记忆审计面板；没有 callId 的记录明确提示无法精确过滤。选择器用 CSS Modules 稳定后缀（`_details` / `_detailTabs` / `_detailBody`），失配时静默隐藏。

## 0.14.0 — 记忆审计与会话轨迹互相精准跳转

- **审计可定位到轨迹**：审计详情新增「在轨迹中定位」。条目上的 `operationId`（记忆工具调用、触发召回的工具调用）直接作为 Trajectory 的 callId 深链；没有 `operationId` 的按轮/步事件请求新增的 `GET /memory/api/anchor`，由 Host 在会话事件窗口里找该 turn/step 的第一个 `tool/call`。找不到时只切到轨迹页，不伪造锚点。
- **轨迹行可回到审计**：新增 `shell.overlay` 徽标，只读观察 Trajectory 选中行的 `data-trajectory-row-key`，按 callId 查出相关审计并在行右侧显示「记忆 N」；点击打开记忆面板「审计」页并按 `op:<callId>` 过滤。会话标题行同时提供固定入口「记忆审计」。
- **会话内新增「记忆」视图**：与 Chat / 轨迹同一个 view ring，按当前会话展示审计；使用宿主传给每个 view 的 `openView` 完成跳转，属于官方扩展路径。主面板不在 view ring 内，通过 `conversation.session` 的 per-session store 调同一个 action（拿不到时退化为只打开会话/轨迹页）。
- **记忆工具调用入审计**：`memory_save/search/list/get/forget` 的每次调用都会记一条 `stage: tool_call` 的锚点（`operationId` = callId，带 turn/step），即使自动召回关闭也保留；信号事件同步写入 `operationId`、`turn`、`step` 与 `signal.callId`，便于把审计和轨迹对上。
- 新增 Host 纯函数 `findTrajectoryAnchor` 与回归测试；客户端新增锚点解析、焦点总线、主面板 store 桥、审计详情跳转的渲染测试。

## 0.13.2 — 修复检索分数全部相同

- **根因**：`search()` 组装最终分数时写成了 `c.id`，而候选对象只有 `c.record`，于是所有候选都落到
  `finalScores` 的同一个 `undefined` 键上 —— 每条命中拿到的都是**最后一个候选**的分数。召回顺序
  一直是对的（排序用的是 `shape`），所以只有分数是错的：工具返回的 `score`、记录页语义检索的
  「得分」全都一样。
- 同一处 `c.id` 还让传给 LLM 重排的候选 id 全变成 `undefined`，重排永远匹配不上；另外重排成功后
  只改了分数、没有重排数组，即使匹配上也不会改变结果顺序。现在两处都修好：候选用
  `c.record.id`，重排成功后按混合分数重新排序（无重排时该排序与原顺序完全一致）。
- 记录页结果卡的「相关度」改名为「得分」：这是排序分（向量/词法命中 × 重要度 × 时效 × 访问次数），
  不是 0~1 的概率，访问次数多时可能大于 1；结果顺序与它一致。
- 回归测试（`search-scores.test.ts`）：只有重要度不同的两条记录必须拿到不同分数（≈0.95 / ≈0.60）；
  重排 prompt 必须包含真实 record id，且重排能把结果顺序翻转（混合分 ≈0.84）。

## 0.13.1 — 语义检索改成 toggle 开关

- 记录页的「语义检索」从普通文字按钮改成真正的 **toggle 开关**：轨道 + 圆点 + 可见的
  「已开启 / 已关闭」，`role="switch"` + `aria-checked`，不再只靠按钮高亮表示状态。
- 造型与「向量服务」开关完全一致，配色全部走宿主主题 token：关闭态轨道 `--dsw-alias-border-l3`
  （不是几乎透明的 border-l1）、圆点 `--dsw-alias-switch-thumb`；开启态轨道
  `--dsw-alias-brand-primary`、圆点 `--dsw-alias-label-primary-foreground`。深色主题下
  轨道与圆点都有足够对比度，没有写死任何色值。
- 向量未配置时开关保持可见但禁用（半透明、轨道仍可辨认），`aria-checked` 仍如实报告 `false`。
- 测试补充：语义控件必须是 `role="switch"`、含 `toggle-track` / `toggle-knob`、开启态带 `.on`，
  状态文案随开关变化；并断言开关文字颜色来自主题 token、不含硬编码色值。

## 0.13.0 — 记录页语义检索与测试内存修复

- **记录页可以主动做语义检索**：搜索框旁边新增「语义检索」开关。开启后搜索不再做关键词过滤，
  而是走 `GET /memory/api/search`，用与 `memory_search` 同一套召回排序（向量 + 词法 + 可选重排）
  返回按相关度排好的结果，卡片上带「相关度」得分；作用域下拉、新建 / 编辑 / 删除照常可用。
- **如实标注检索出处**：结果说明会写明是「语义排序」还是「关键词回退」，并给出向量覆盖率
  （`已嵌入 / 总记录数`）；向量未启用、记录还没嵌入、向量服务无响应、旧 provider 四种情况分别说明原因，
  不把词法结果冒充成语义结果。嵌入完成后面板会自动重跑并刷成语义结果。
- **语义检索是只读浏览**：新增 provider 方法 `searchForPanel`，复用 `search()` 的召回与打分，
  但不写 `accessCount` / `lastAccessedAt`（这两个值是召回排序的输入，面板里看一眼不该把排序带偏），
  并在结果里报告向量通道是否真的参与。`search()` 新增两个内部开关（`vector` / `touch`），
  工具与注入的调用路径不受影响。
- **面板 `/search` 路由**：`q` 为空或 `topK` 非法返回 400；非法 scope 与 `/records` 同口径返回 400；
  不存在的 scope 返回空结果且不创建任何文件；旧 provider（只有 `search` 或只有 `store`）有明确的降级路径。
- **修复 client 渲染测试的堆爆炸**：测试脚手架的 `useEffect` 会跨多轮渲染累积，`runEffects()`
  把历史轮次的 effect 全部重放，效应量级按轮数指数增长（审计页自动刷新后约 100MB/测试，
  在默认 2GB 堆上直接 OOM）。改为每轮渲染只保留本轮 effect（更贴近 React 的提交语义），
  用例从 45 秒 / OOM 降到 3 秒内跑完。
- 测试：新增 provider `searchForPanel`（向量 / 词法 / 无向量 / 嵌入失败）、面板 `/search`
  （校验、作用域、降级、只读、不建文件）、客户端（开关、请求、结果说明、相关度、禁用态与回退文案）
  与包装层转发用例；全量 337 项 336 通过 1 跳过。

## 0.12.7 — 审计详情滚动与锚定浮窗

- **详情底部不再被裁切**：审计页高度收紧到 `100vh - 210px`；详情面板改为 `height:auto` +
  `max-height:calc(100vh - 340px)` + `overflow-y:auto`，并加 20px 底部内边距；「原始结构化事件」
  等底部内容可以完整滚入视口。
- **浮窗不再跟随鼠标**：浮窗改为根据 ID 气泡的 `getBoundingClientRect()` 固定定位（下方优先，
  空间不足自动翻到上方），不再随 mousemove 移动。
- **hover 延迟 + 可移入浮窗**：进入 ID 气泡后等待 350ms 才显示；显示后鼠标移到浮窗内不会隐藏，
  离开气泡/浮窗 220ms 后隐藏；不再需要重新 hover 才能看到完整 ID（浮窗标题/内容已含完整 ID）。
- 浮窗改为 `pointer-events:auto` 且可滚动，长正文可以直接在浮窗内查看/滚动。
- **点击直接跳转**：点击 ID 气泡或浮窗本身都直接执行跳转（记忆 → 记录页并展开，会话 → 打开会话）。
- 测试更新：hover 延迟后显示完整 ID、记忆原文/会话标题，点击回调仍正确。

## 0.12.6 — 审计详情分类、滚动与关联跳转

- **详情完整可滚动**：审计页采用固定视口高度 + `grid-template-rows:minmax(0,1fr)`，详情面板 `height:100%` 独立滚动，长内容可以滚到底部；整页不滚动。
- **选择与省略分类展示**：详情里按组显示「选中正文 / 本次新增 / 标签索引 / 省略（按原因分组）/ 去重跳过」，每组有数量；候选与可枚举 ID 的关系有说明，不再混成一排。
- **记忆 ID 浮窗**：hover 显示记录类型、作用域、重要度、标签与原文摘要；点击跳到「记录」页并自动展开该记录（`RecordCard` 新增 focus 展开）。记录不在当前列表时通过 `/records?id=` 精确补查。
- **会话 ID 浮窗与跳转**：hover 显示会话标题/cwd/更新时间/运行状态；点击通过宿主 `uiWorkspace.openSession` 打开会话（旧宿主退回 hash 路由）。
- 面板 `/records` 新增 `id`（精确或前缀）过滤，供审计详情按 ID 补查。
- 测试补充：详情 ID 分组、记忆/会话 ID hover 浮窗与点击回调、记录页自动展开；全量 323 项 322 通过 1 跳过。

## 0.12.5 — 审计表头与行严格对齐

- 表头移入滚动容器内部并设为 sticky：表头与行共享同一个内容宽度（含滚动条），不再出现标题比内容偏左。
- 表头与行统一 `box-sizing: border-box`，使用相同的 1px 透明/实线边框与 9px 水平内边距，列起点逐像素一致。
- 重新分配列宽：通道 140、触发/阶段 `minmax(150px,1.3fr)`、候选 `minmax(110px,.8fr)`、预算 112、
  投递 `minmax(108px,.9fr)`、结果 92；总宽度仍自适应，触发和投递不再被截断。
- 行内预算改为紧凑条（flex：进度条 + `used/budget`），不再套用详情页的三列预算网格，避免数字被裁切。
- 测试新增：表头存在、行内预算为紧凑条、表头列名可见。

## 0.12.4 — 审计页自动刷新与窗口内布局

- **自动刷新**：默认开启，间隔 0.5 秒；可关闭，并可在 0.5 / 1 / 2 / 5 / 10 秒之间切换。
  刷新在页面隐藏时跳过；静默刷新不显示加载态、不影响当前筛选与选中详情。
- **精简顶部**：移除“记忆审计”标题、解释文本和右侧“内存模式”气泡；保留带边框的内存模式提示。
- **窗口内布局**：审计页固定为视口高度，整页不再上下滚动；只有事件列表与详情各自滚动。
- **列表标题栏**：新增与行对齐的表头（时间 / 通道·事件 / 触发·阶段 / 候选·选中·省略 / 预算 / 投递 / 结果）；
  收窄触发/阶段列，放宽结果列，数值列自适应。
- **操作反馈就地显示**：“已复制”显示在复制按钮旁，导出结果显示在导出按钮旁，不再固定在顶部。
- 测试补充：审计页无标题/解释文本、自动刷新开关可见、列表位于滚动容器、筛选用自绘控件、两行筛选布局。

## 0.12.3 — 审计页筛选与滚动布局优化

- 筛选区改为两行紧凑布局：会话/通道/结果/时间范围/搜索/仅看问题/刷新在第一行，
  触发源、自定义日期、清空筛选与导出在第二行；搜索框自适应占满剩余宽度。
- 时间范围改为自绘下拉（全部 / 15 分钟 / 1 小时 / 24 小时 / 7 天 / 30 天 / 自定义）；
  “仅看问题”改用与设置页一致的自绘开关，不再使用原生 checkbox/date 控件。
- 审计事件列表放入独立纵向滚动容器（`max-height: min(58vh, 620px)`，细滚动条，
  `overscroll-behavior: contain`），筛选/详情区域保持固定，不再让整页随事件变长。
- 补充渲染测试：审计列表必须位于滚动容器、筛选分两行、筛选区不含原生 date/checkbox。

## 0.12.2 — 修复面板审计接口未转发

- **根因**：审计方法加在 `LocalMemoryService` 上，但面板通过 `ctx.get('memory')` 拿到的是
  `CordisMemoryService` 包装实例；包装层没有转发 `injectAudit / injectAuditPage /
  injectAuditStats / attachInjectAudit / detachInjectAudit`，所以 0.12.1 的「审计」页显示
  “provider 未提供注入审计接口”。
- 在 `CordisMemoryService` 上补齐五个转发方法；新增 `service-delegation.test.ts` 直接断言
  包装层暴露这些方法，防止再次“实现了但服务上看不到”。
- 升级后需要重启 DSH（或让宿主重新加载 provider），只刷新页面仍会命中旧的服务实例。

## 0.12.1 — 审计 v2 收尾

- 审计详情键值对使用唯一 key；补充日期/搜索/触发源输入的可访问标签；会话选择器回填当前选择。
- 工具栏增加「导出 JSON」（与 JSONL 同样走当前筛选）；导出仍只包含脱敏字段。
- 摘要渲染抛错也记 `source_load` 失败（`render_failed`），不再把异常带进 pre-step。
- 召回有正文但有省略时 outcome 记为 `partial`（`injected_partial`），避免把“部分注入”当成完全成功。

## 0.12.0 — 注入审计 v2

- **审计 schema v2**：事件统一带 `schemaVersion / id / seq / at / kind / channel / stage / outcome / reasonCode`，
  区分 `evaluation / delivery / signal / lifecycle / error`；新增 `filter`、`sourceLoad`、`limits`、`scopes`、
  `delivery`、`rules.injectedIds/omittedIds` 等可核对字段。旧字段仍保留兼容。
- **评估与投递分离**：评估先收集，最终消息通过保护检查后再写 `delivery`。宿主没有回执时记
  `delivery.status="unknown"`（面板显示“已准备（投递未确认）”），不把评估中的“选中”说成“已投递”；
  被重复保护/格式保护拦下时记 `suppressed` / `rejected` 与原因。
- **失败与跳过可见**：摘要加载失败、规则加载失败、无候选、全部超预算、标签过滤、退役排除、同一 query 跳过、
  关闭开关、空 query、compaction 都留下事件或明确计数，不再静默消失。
- **安全边界统一**：信号观察也走 `sanitizeAuditText`；先限制扫描长度再脱敏，最后截 200 字。审计不再保存原始
  `signal.query`。面板仍只暴露脱敏后的文本/哈希/字符数。
- **有界存储**：全局容量 2000、每会话 200，优先保留 digest / rules / delivery / error；暴露
  `capacity / dropped / writeErrors / persistence`，容量淘汰可解释。仍为内存模式，重启后丢失，文档与 UI 均明确提示。
- **类型化 sink / 生命周期**：provider 支持 `injectAuditPage / injectAuditStats / detachInjectAudit`；
  注入半边 dispose 时按 sink 身份解绑，provider 退出时释放，避免面板读到已停止更新的旧 store。
- **面板 API**：`GET /audit` 支持 `session / trace / operation / memory / channel / trigger / outcome / problem /
  since / until / limit / cursor`，稳定 `seq` 游标分页；新增 `/audit/stats` 与 `/audit/export`（JSON/JSONL，
  导出当前筛选）。旧的 `?session=` 调用保持兼容。
- **独立「审计」标签页**：事件流、概览统计、筛选工具栏、分页、详情抽屉（作用域/限制/过滤/省略/预算/投递/错误/
  原始 JSON）、复制 ID/JSON、导出、真实空状态与内存模式/丢弃/写入失败提示。
- **测试**：新增 apply 审计链路测试（stub 宿主 `createUserMessage`）、store v2 / 分页 / 副本 / 脱敏测试、
  API v2 / 导出 / store 解耦测试、provider 解绑与透传测试、审计标签页渲染测试。全量 322 项中 321 通过（1 跳过）。

## 0.11.1 — 项目作用域路径写法统一

- **事故**：0.7.0 引入 `memory_save({ path })` 时只削掉末尾分隔符，于是 Windows 上 `D:/repo` 与
  `D:\repo` 算成两个 `project:` 键、落成两个 scope 文件（sha1 不同）。写入用的是正斜杠，
  而会话读路径用的是宿主给的 `header.cwd`（反斜杠），那份记忆在工作区里**永远读不到**，
  面板/清单里还会出现两个同名绝对路径。
- **写路径统一**：`canonicalWorkspacePath()` 只做"绝不可能指向另一个目录"的改写 ——
  Windows 绝对路径统一分隔符、消掉 `.`/`..` 与末尾分隔符、盘符大写；POSIX 路径原样；
  非绝对路径不动（不拿 profile 目录去猜）。工具 `path` 参数、显式 `project:<路径>`、
  宿主会话 cwd 三处都过这一遍，读写口径一致。
- **历史数据自愈**：启动（Cordis 装配）时 `reconcileScopes()` 按 `projectScopeIdentity()`
  把"同一目录的不同写法"并到规范键：记录按 id 迁移（向量维度匹配时一起搬）、别名跟着走、
  迁空的 scope 文件由 flush 删除。只有变体存在时也会改名，否则会话读规范键仍然看不到。
  每进程只跑一次；多进程并发由 flush 的"锁内重读 + 只合并本进程增量"兜底。
- **读路径**：`listSync`（注入用）也过规范化，避免"工具读得到、注入读不到"。
- 新增 `scope-path-variants.test.ts`（写法归一、`path` 参数、历史分叉合并、`discoverScopes` 顺带合并）
  并调整既有导入/导出测试到规范写法。
- 已知限制：仅大小写不同的项目键（`D:\Repo` vs `D:\repo`）不会在写入时折叠，按记录数归到同一个
  scope 后，下次启动若出现新的写法差异仍会再合并一次；分隔符差异（本次事故）已完全统一。

## 0.11.0 — 更名「记忆系统」+ README 重写

- 插件显示名从「长期记忆」改为「记忆系统」（en: **Memory System**），覆盖插件列表、设置侧栏、左侧栏入口与面板标题。
- README 重写并补齐新截图：记录、记忆树、设置、向量服务。图片改为绝对地址，npm 页面也能正常显示。
- 无 API、配置项或数据格式变更；从旧版升级后重启一次 DSH 即可看到新名字。

## 历史版本

- **0.10.1** —— 修复深色模式下开关看不清:
  - 设置卡片的 `.switch` 与向量服务的 `.toggle` 都把圆点写死成 `#fff`,而深色主题的 `--dsw-alias-brand-primary` 是近白色(`#f9fafb`),开启态白点直接融进白轨道(对比度约 1.05:1);关闭态轨道用 `--dsw-alias-border-l1`(约 6% 透明度),在深浅色下都几乎不可见。
  - 两套开关改为跟随宿主 `[role=switch]` 的 token:关闭态轨道 `--dsw-alias-border-l3`、圆点 `--dsw-alias-switch-thumb`;开启态圆点 `--dsw-alias-label-primary-foreground`。浅色模式行为不变,深色模式轨道和圆点都可辨。
  - 新增回归测试:断言两套开关使用上述 token,不再出现 `#fff` 与 `border-l1`。
- **0.10.0** —— 存储层可多进程共用 + 向量身份带上 pooling(issue #3):
  - **跨进程安全**:不再"每个 scope 只读盘一次 + 内存快照整份重写"。每个 scope 一把锁文件(`openSync(…, 'wx')`,Windows 上 `EPERM`/`EACCES` 也按"已存在"处理),`flush()` 在锁内**重新读盘**、只把本次的增量(新增/更新/删除)合并进去;tmp 文件名带 pid + 随机后缀,两个进程并发写不会撞名破坏原子性。陈旧锁(持有者已死或 10s 未动)会被接管。
  - **读路径能看见别的进程的写入**:每 1s 限流 stat 一次,`mtime:size` 变了就重新读盘,不用重启。
  - **向量边车同样先读后写**:整份重写前先合并磁盘上同身份的条目,不覆盖别人刚追加的向量。
  - **`pooling` 进身份头**:`.vec` 首行从 `#model\tdims` 变成 `#model\tdims\tpooling`。同一个模型换 `--pooling` 就是一个新的向量空间(实测 qwen3-embedding 上 `last` 与 `cls` 的余弦只有 0.35),以前校验会静默放行。**老边车(两段)按兼容接受**,不做全量重嵌;下一次写向量时自动升级成三段。
  - **删空 scope 的判定改成"合并之后"**:别的进程写进去的记录不会被误判成"删空"而连文件一起删掉。
  - 顺手修掉 `wipeAllRecords()` 里的 `store.flushSync()`(MemoryStore 没有这个方法,异常被 catch 吞掉,实际没有同步落盘)。
  - 新增测试:`multiprocess.test.ts`(两实例交错写、删除不复活、跨实例可见性、**4 个真实子进程并发写零丢失**、不留 `.lock`/`.tmp`)与 `pooling-identity.test.ts`(三段身份、旧头兼容与升级、换 pooling 作废、无头边车丢弃)。
- **0.9.10** —— 修复 `memory_get` 没有注册:
  - `memoryTools()` 一直有 `memory_get` 的实现，但工具注册层漏了 `register(tools.memory_get, …)`，所以模型侧只能看到 save/search/forget/list 四个工具。
  - 现在注册完整五个工具；`memory_get` 输出完整 id、作用域、类型、标签和全文，找不到的 id 单独列出。
  - 新增静态守卫测试：`memoryTools` 里的每个工具都必须在 `apply.ts` 注册，防止再次“实现了但没注册”。
- **0.9.9** —— 收敛自动召回作用域与相关性:
  - 自动召回只检索 **global + 当前会话 + 当前工作区** 三个标准作用域。
  - 不再把 `inject.extraScopes` 的自定义作用域或 fork 父会话带进自动召回;普通每轮召回仍按原配置。
  - 标签触发的召回要求命中记录真的带该标签(或同义词);一个泛标签不会再靠向量相似度把完全无关的全局记忆带进来。
  - `pickQueryText` 只取**人类 user 消息**,跳过 memory / runtime / time / skill 等合成上下文,避免把上一块召回摘要当成下一轮查询。
  - `autoRecallScopes()`、合成消息过滤、标签过滤都有单元测试。
- **0.9.8** —— 设置页重写为卡片式:
  - 每个开关都有可见 label、说明和「已开启 / 已关闭」状态,不再只靠 tooltip;数值项也有独立 label 与提示。
  - 分组改成卡片:每轮召回 / 印象形态 / 会话摘要 / 记忆使用策略 / 硬性规则 / 自动召回 / 轮末提醒 / 侧栏入口;规则卡显示当前规则条数与作用域数。
  - 自动召回标签编辑器并入「自动召回」卡,保存按钮与说明同屏;数据导出 / 导入独立成卡。
  - 窄面板自动单列;新增回归测试,断言每个开关都有可见 label、hint 和状态文案。
- **0.9.7** —— 行为召回从“固定发布/部署模式”改成**标签匹配**:
  - `autoRecall.tags` 是可编辑标签列表,不再要求写正则;默认并入记忆库里已有的标签(`useMemoryTags`),所以不需要把每个标签抄进设置。
  - 匹配源扩到可见 `assistant/message` text 块、`todo/write` 任务清单、`command/run`、`goal/change`、`tool/call` 的 name/description/参数,以及 `tool/result` 失败描述;不读取 hidden reasoning。
  - 工具失败始终用该调用自己的 `description` 做检索查询;取不到才退回错误类别。
  - 标签支持中英最小同义词(`deploy` ↔ 部署、`database` ↔ 数据库等);词法检索把记录标签并入可检索文本。
  - 面板新增自动召回设置与标签编辑器;审计 signal 记录命中标签与来源。
  - 测试覆盖标签触发、description 优先、assistant text/todo/command/goal 提取、跨语言标签、标签检索与设置归一化。
- **0.9.6** —— 注入可靠性改造:
  - 摘要默认正文预算 400 → 800;旧版 `settings.json` 里仍是 400 且没有 `hintBudget` 的配置会在加载时迁移到 800,显式带 `hintBudget` 的配置不动。新增候选/正文/`top_k`/预算/退役/过期互斥统计,任何截断都有原因。
  - 被截断记录生成独立标签索引(id + 标签/主题 + 类型 + 作用域),标签有独立预算与条数上限;mandatory/pinned 与发布/部署/凭据类标签优先保留。
  - `supersedes` 旧记录统一从摘要、规则段、自动召回中退役;`memory_search` / `memory_get` 仍保留历史。
  - 规则段支持 `mandatory` / `pinned` 标签,超出预算时输出警告;规则溢出不再静默。
  - 按会话 + 记忆 id/版本去重,区分 `hint_injected` 与 `content_injected`;只给过标签的记忆可在任务命中后补正文,内容更新会重新评估;compaction 后重置摘要与去重状态。
  - 监听 `session/event` 的 `tool/call` / `tool/result`,对 `npm publish`、`git push`、部署和工具失败做定向增量召回;失败按 `MISSING_CREDENTIAL` / `PERMISSION_DENIED` / `TIMEOUT` / `ABORTED_UNKNOWN` 分类。
  - 新增内存审计环与 `GET /memory/api/audit`;记录触发原因、阶段、候选、正文、标签、去重、省略原因和各通道预算,不记录凭据。
  - 测试新增摘要截断/标签索引/退役/mandatory/会话级状态/审计/行为信号,以及一次完整的「摘要标签 → 高风险工具 → 正文召回 → 工具失败诊断」链路。
- **0.9.5** —— 新增「记忆树」标签页:
  - 所有作用域的记忆按 **作用域 → 类型 → 记录** 分层展示,根节点是总数;记录卡按类型着色(事实 / 决策 / 偏好 / 流程 / 笔记 / 规则),修正/被修正各有徽标。
  - `supersedes` 是点对点关系、不是层级,所以不改树结构:金色虚线从修正版弯到旧版的右缘,悬停或选中任意一端时,两端与整条修正链一起点亮;关闭「修正连线」可只看结构。
  - 交互:搜索(命中高亮、其余淡出)、按类型逐个开关(带计数)、作用域筛选、折叠作用域 / 类型、全部展开 / 只看作用域、缩放 / 适应;点记录打开详情抽屉(全文、标签、重要度、时间、id、双向修正链,关系项可直接跳到另一端)。
  - 布局用固定三层列 + 父节点在子树高度里居中,首次进入按画布宽度自动缩放并把根节点滚到视口中央;记录多时纵向滚动,不把面板撑长。
  - 测试:布局纯函数(分组、折叠、类型筛选、修正边只连两端都可见的记录)+ 面板标签切换冒烟;README 增加预览图。
- **0.9.4** —— 侧栏图标改回单色线稿:
  - 0.9.3 把彩色年轮瓦片放进了左侧栏入口和设置侧栏,和那一列 16px 单色线稿图标不一致。现在两处都画成**年轮线稿**:圆角瓦片轮廓 + 1.75 圈螺旋,16 网格、`fill:none`、`stroke:currentColor`、1.3 描边,深浅主题自动跟随文字色。
  - 插件列表的彩色 `icon.svg` 不变 —— 那是插件的品牌美术,只服务 30/36px 的插件卡片/行,不参与侧栏。
  - 冒烟测试改成断言侧栏图形是两条描边(`currentColor` / 1.3)、没有渐变,且 React 与 DOM 两条渲染路径的路径数据一致。
- **0.9.3** —— 侧栏图标统一成插件美术:
  - 左侧栏「记忆」入口和设置侧栏那一行原来各画各的(单色线稿芯片 / 宿主回退的齿轮),和插件列表里的年轮对不上。现在两处都直接使用 **`icon.svg` 的年轮瓦片本体**,按 `viewBox` 缩放到 16px(瓦片约 12.4px、年轮约 1.13px),三个入口是同一只图形。
  - 设置侧栏仍是把宿主那颗 16px `svg` 的孩子换掉、`viewBox` 改到 36 网格,不动布局;两处渐变的 id 分开(`logo` / `nav`),同页同时出现也不会撞 id。
  - 渲染冒烟测试新增几何/配色对账:侧栏路径必须逐字等于 `icon.svg` 的螺旋,深咖/香槟金四种颜色必须一致 —— 防止以后又退回线稿。
- **0.9.2** —— 规则增量的去重口径改成「**上一轮开始时的规则快照**」:
  - 以前按「历史里出现过的规则行」去重,而系统提示是每步重渲染的:一条规则被编辑后,如果系统提示在同一步里已经刷新成新文本,下一轮就**不会再补**,编辑等于被吞掉。
  - 现在每个会话记住每条规则 id 在**上一轮开始时**的渲染行:新增 → 补;同一 id 的行变了(编辑)→ 补,即使系统提示已经刷新;没变 → 不补。编辑回旧文本也算"变了",会补一次。
  - 宿主重启 / 第一次见到某个会话时没有快照,用「系统提示 + 历史增量块」里已经出现的规则行做种子,所以不会整批重提醒。
- **0.9.1** —— 插件列表只显示包名的问题:**加了显示名与图标**。
  - 宿主 `readPluginMeta` 只读包内 `locale/<lang>.json` 的 `meta.title` / `meta.description`(且必须能通过 `exports` 解析),缺失就回退成包名 —— 所以插件列表里一直是 `@restregular/dsh-memory` + 一长串 `package.json` 描述。现在 `locale/zh.json` 显示「**长期记忆**」,`locale/en.json` 显示「Long-term Memory」,描述也压成一行。
  - 图标从蓝色芯片换成**年轮**:深咖 `#3B2D20 → #120E0A` 圆角瓦片 + 香槟金 `#F8E2B4 → #BF8230` 螺旋(记忆是时间累积出来的年轮)。刻意避开插件列表里扎堆的蓝/白底,30px 行高下仍是一条完整的线。
  - **升级后需要重启一次 DSH**:宿主的 Node 进程会缓存 `package.json` 的 `exports` 映射。如果宿主启动时解析过**没有 locale 导出**的旧版,原地更新后列表会暂时仍显示包名(图标/描述已经是新的 —— 它们直接读文件);重启一次桌面端就恢复,之后的版本更新不再需要。
  - 构建与产物测试补了护栏:`locale` 两个文件 + `exports` 放行 + `icon.svg` 体积/格式,任何一项缺失都会构建失败(否则只会静默显示成包名)。
- **0.9.0** —— **规则变更会跟进旧会话**:
  - 以前在别的会话里新加一条 `kind=rule`,旧会话继续聊时只有系统提示段的文本会刷新 —— 不产生对话消息,模型未必会重读;而且规则段有 300 token 预算,新规则可能被更重要的旧规则挤出常驻段。
  - 现在每轮第一步比一次「该系统提示里的规则行 ∪ 历史里注入过的增量行」与当前规则,把新增/改过的补成一条 `source.kind='memory'` 消息(与召回/摘要同一条卡片来源),只提醒没出现过的;新会话第一步不补(系统提示本来就全有)。
  - 面板「设置 → 硬性规则」新增**变更提醒**开关(`rules.delta`,默认开);关掉只停这条提醒,常驻段与检索不受影响。
- **0.8.0** —— 「服务 → 维护」新增**重建全部向量**:
  - 一键把所有记录的向量(内存 + 磁盘)作废、重新排队并按当前模型重嵌,用于换过模型或怀疑向量与内容对不上时修复;只显示在两个条件都满足时(配置了后端且启用),两步确认,后台执行、不阻塞请求。
  - 进度看「待嵌入向量」:面板在有待嵌入时每 **1.5s** 自动刷新列表徽标与计数(上限 300 次);从其它标签切回「记录」也会立即刷新一次。
  - 重建期间向量检索暂时只用词法,完成一条恢复一条。
- **0.7.3** —— 修复「编辑一条记忆后一直显示待嵌入」:
  - 面板 `/update` 改内容时只删了内存里的向量、**没有把 `.vec` 标脏**,重启后旧向量仍在磁盘上,会被当成“已嵌入”继续用(而且内容已经变了)。现在旧向量在内存与磁盘上一并作废。
  - 编辑后**立即重建这一条**的向量(不再等 60s 的定时回填);重建失败才留在队列里由重试兜底。
  - 面板在有「待嵌入」时每 2s 自动刷新列表与统计(最多 30 次),徽标与计数会自己归零,不用切标签/重进面板。
- **0.7.2** —— Star / issue 那行改为居中展示。
- **0.7.1** —— 「服务」页底部加了 Star / issue 入口:「觉得好用？⭐ 去 GitHub 点个 Star · 💬 反馈建议 / 提 issue」,两段都是外链(仓库主页 / 新建 issue)。
- **0.7.0** —— 作用域语义:**`path` 指定工作区,`scope` 用作作用域显示名(别名)**。
  - `memory_save({ path: "D:/proj", scope: "我的项目" })` 写入 `project:D:/proj`;省略 `scope` 时名字就是路径。
  - 项目作用域的身份仍是 `project:<绝对路径>`,别名只是显示/引用层,不迁移数据;别名支持在读路径直接使用。
  - 同一路径同名幂等,不同路径同名**拒绝保存**(`SCOPE_NAME_TAKEN`);只有项目作用域可重命名(`global`/`session` 报 `SCOPE_NAME_UNSUPPORTED`);`path` 与 `scope:"global"/"session"` 组合报 `PATH_SCOPE_CONFLICT`。
  - 相对 `path` 按会话 cwd 解析,末尾分隔符会被归一,别名落盘 `<storeDir>/scopes.json`。
- **0.6.7** —— 记录卡展开后显示**完整 id**(等宽字体,点击复制)与**标签**;折叠时只保留预览与徽标,列表更安静。
- **0.6.6** —— 记录卡显示**标签气泡**(之前标签只存不显示,新建后看不到,容易误以为没保存);“修正”关系双向标注:修正版显示「修正自 <旧 id 前 8 位>」,被覆盖的旧记录显示「已被修正」(旧记录仍可检索,只是排序降权 0.3×);面板 `/records` 补齐 `supersededBy` 反查;新建表单的标签输入加了标签名与示例。
- **0.6.5** —— 统计卡从「服务」移到「**记录**」页顶部(和记忆列表放在一起),滚动容器高度相应扣掉统计卡那一档。
- **0.6.4** —— 标签命名对齐:概览页改名「**服务**」,记忆列表页改名「**记录**」(默认打开);从侧栏入口打开时,记录列表的滚动容器跟着窗口高度长高,不再停在设置面板那档 62vh。
- **0.6.3** —— 面板拆成三个标签:服务(统计 / 向量服务 / 维护)、**记录**(记忆列表,默认打开;列表放进独立滚动容器,滚动条为自定义细圆头样式,记忆再多也不把面板撑长)、设置(注入开关与导入导出)。
- **0.6.2** —— 设置页**去掉「保存设置」按钮**:开关拨动、数值改动即保存(连续调数值会合并成一次请求),页内只留一行“已保存”提示;顶部说明改成与行为一致的一句话(“设置保存在记忆数据目录的 settings.json”),不再写“保存后生效/无需重启”这类与实际操作不符的描述。
- **0.6.1** —— 面板与工具打磨:
  - **标签页**改成分段式按钮(选中项浅底 + 品牌色),记录页各区块之间补上间距。
  - **设置项**统一成开关按钮(不再用复选框 + “启用”文字),每条提示压到一行。
  - **侧栏入口**:新增设置开关(默认关),开启后在左侧栏「插件」下方出现「记忆」,点击在主界面打开面板;设置页里的入口不变。
  - **`memory_get`**:召回 / 摘要每行开头带 8 位 id 前缀,可按 id 或前缀直接取全文,省掉一次检索(检索耗时随模型/配置浮动)。
  - **提示词**:策略段改成“更新过时的记忆并明确告诉用户哪些过时记忆已变更”;会话摘要去掉“省得你重复摸索”;召回提示改为“以下是与你这次请求可能相关的记忆摘要”。
  - **规则可见性**:关闭「硬性规则」只影响系统提示常驻段,`memory_search` / `memory_list` / `memory_get` 仍能拿到 `kind=rule` 的记录(开关是注入开关,不是数据访问开关;面板里已写明)。
- **0.6.0** —— 注入分层,面板加「设置」标签页:
  - **印象形态召回**:每轮召回默认只给每条记忆的开头(默认 120 字)+「需要细节用 memory_search」的指引,不再一次灌 300 字全文;面板可关掉退回长文。
  - **会话摘要**:会话第一步注入一次概览 —— 项目 + global 按「新鲜度(30 天半衰期)× 重要度」挑 8 条,同分时会话 > 项目 > 自定义 > 全局。
  - **记忆使用策略**:系统提示常驻段,写清什么时候该查、查到怎么复用、查不到时低风险推断 / 高风险先问用户、什么时候该写。
  - **硬性规则**:新增记忆类型 `rule`,`kind=rule` 的记忆进系统提示常驻段(限量 10 条 / 300 token);能机械校验的规则建议做成钩子。
  - **轮末提醒**:可选(默认关),本轮跑过多步时,下一轮开头提醒「若产生了可复用结论先 memory_save」。
  - **面板设置页**:以上逐项开关 + 数值(条数 / 预算 / 每条字数),保存即生效;落盘 `<storeDir>/settings.json`。
  - **新建记忆 / 规则**:记录页「新建」,作用域可选现有作用域或直接填 `project:<路径>` / `session:<id>` / 自定义名,类型含 `rule`。
  - **导入 / 导出**:导出纯文本 JSON(不含向量),导入时按当前模型重新嵌入,按「作用域 + 内容」去重,单次上限 5000 条。
  - 摘要 / 召回 / 提醒合并成**同一条** `source.kind='memory'` 消息,不再一步两张卡片;注入按内容幂等,重复激活也不会出现两份。
- **0.5.6** —— **`project:` 作用域此前是失效的**。项目键本应跟着工作区走,但代码把 `project:${process.cwd()}` 当"显式配置"抢先传进解析函数,而 `process.cwd()` 在 DSH 里是**服务进程的启动目录 = profile 目录**(`~/.dsh/profiles/<name>`),不是工作区。后果:该 profile 下**所有项目的项目级记忆挤进同一个桶**(`project:C:\Users\…\.dsh\profiles\desktop`),互相被检索到,而真正的 `project:<工作区>` 永远是空的;面板「当前项目」也指向那里。三处同一份逻辑(服务解析、装配层默认、工具层各算一份)全部统一:**会话 `cwd` > 显式配置 `projectScope` > `process.cwd()`**,工具层改为向服务端要解析结果(`projectKeyFor`),不再自己算。显式配置现在会正确脱掉 `project:` 前缀,不再拼出 `project:project:/x`。之前写进错误桶里的数据不会自动搬家(那需要判断哪条属于哪个项目),受影响的话请手动重存。
- **0.5.5** —— 侧栏图标改成**与那一列同风格**的线稿芯片。0.5.4 虽然修好了"空一格",但画的是"蓝色瓦片 + 深墨蓝芯片"的实心方块,那是**插件管理器卡片/行**(36/30px,`icon.svg`)那套插件美术;而设置侧栏这一列全是 16px 单色细线图标(宿主内置 `Icon*OutlineMedium`:16 网格、`fill:none`、`stroke:currentColor`、线宽 1.3),实心蓝块混在里面格格不入。现在只用宿主渲染的那颗 svg 的**子节点**画线稿芯片(圆角方 + 内方 + 四引脚,1.3 描边、跟随主题),尺寸/对齐/行高仍由宿主保证。三条被验证过走不通的路都写进了代码注释:`::before` 补一个(盒子不成形 → 空一格)、给 svg 上背景(画不出描边线稿)、`content: url(...)` 替换 svg 内容(SVG 不支持 content 替换)。
- **0.5.4** —— 修 0.5.3 的图标空洞。0.5.3 是"把齿轮 `display:none` 藏掉、再用 `::before` 在同一格补一个记号",真机上出现**齿轮没了、记号也没画出来**,只剩一个空位。改成**就地覆盖**那颗 svg(不再隐藏、不再插节点)。同时删掉 0.1.0 遗留的空壳目录 `packages/dsh-memory-panel`(0.4.0 起已被单包取代),免得它继续干扰"哪个子包才是可安装的"这类判断。
- **0.5.3** —— 设置页侧栏「记忆」那一行的图标。宿主 `dsh-client-ui-settings-general` 把导航图标写死在 `navIcon(id)` 里:只有 `account` / `models` / `agent-presets` / `plugins` / `archived-sessions` 五个 id 有专属图标,其余(含 `memory`)一律回退成**齿轮**;`settings.section` 的注册契约里没有 icon 字段,宿主也不读包的 `icon`(那个只用于插件管理器)。所以插件侧按宿主的类名约定做了一次**定向覆盖**。标记只打在"文案等于「记忆」"的那个按钮上,其它区块不受影响;宿主类名约定一旦改变,规则匹配不到就自动退回齿轮。
- **0.5.2** —— 新图标:插件图标换成"芯片"记号(内存条的直白隐喻)。仍是宿主内置插件美术那套规范(36×36 画布、蓝色渐变圆角瓦片 `#69B9FF → #324DE2`、外层统一缩到 26/28),但记号改用**深墨蓝 `#0E1C58` 的圆角方 + 中心点**,而不是白色细描边 —— 这个图标同时出现在**浅色主题**下(插件管理器的卡片/行、设置导航),瓦片顶部是亮蓝,白描边在 36px 就糊成"蓝方块+白点";深墨蓝在整块渐变上都够暗,缩到 16px 仍可辨。同时去掉 SVG 里的固定 `width/height`,显示尺寸交给宿主(行 30 / 卡片 36)。
- **0.5.1** —— 清理空作用域文件:作用域被删空后(删掉最后一条、或 `POST /data/wipe`),它的 `.jsonl` 与 `.vec` 会在下一次落盘时一起移除,不再留 0 字节文件与只剩身份头的边车;下次写同一个名字会重新创建。`global.jsonl` 是唯一例外(保留作用域只清内容、留文件)。同版本的旧文件行为不变,无数据迁移。
- **0.5.0** —— 作用域重构:
  - **默认作用域 = 当前会话**:`memory_save` 省略 `scope` 时写进 `session:<会话 id>`(子代理共享父会话;拿不到会话信息或 `scopes.session: false` 时回退当前项目,不报错)。
  - **读写默认一致**:0.4.x 的写路径默认是 `project:<cwd>`、而 provider 的读路径默认是 `global` —— 写进去的记忆默认检索不到。现在两边都是「会话 + 项目 + global」合并去重(同分时 session > project > 自定义 > global)。
  - **自定义作用域**:`scope` 可以填任意名字(如 `handbook`、`项目笔记`),首次写入时自动创建;新增 `scopes.custom.enabled` / `scopes.custom.max`(默认 200,只统计自定义的)与 `SCOPE_LIMIT` / `SCOPE_INVALID` 明确报错 —— **取消了"认不出的 scope 静默回退默认值"**。
  - **`scope: 'all'`**(或 `*`)跨所有已发现作用域读取;写入路径明确报错。`memory_forget({query})` 默认只作用于当前会话,`all` + query 直接拒绝,防批量误删。
  - **读路径不再创建文件**:`memory_search` / `memory_list` / `memory_forget` / 面板对不存在的 scope 返回空结果;只有 `memory_save` 才会建文件。
  - 面板:作用域下拉与「作用域数」动态枚举现存作用域,会话 scope 显示会话标题(拿不到就「会话 <id 前 8 位>」)。
  - **不迁移、不重命名任何文件**:旧的 `global.jsonl` 与 `projects/<sha1>.jsonl` 仍按原路径原样读写;`tools.defaultScope` 保留,新增取值 `session` 并作为默认。
  - 要完全保持 0.4.x 的写行为:`tools.defaultScope: project`。
- **0.4.0** —— 单包合并里程碑:面板并入主包(一条 entry)、模型清单与硬件推荐、自定义 GGUF、运行时风味、"一次只保留一份"。
- **0.3.x 及更早** —— 拆分结构(provider / tools / inject / panel 各自独立 entry)。从 0.3.x 升级请按上面的单行 entry 重新挂载,并把旧的多条 entry 删掉。
