/**
 * 所有「会注入上下文的提示词」的内置默认值。
 *
 * 为什么放在 provider 半边：这些提示词现在是**可改设置**（面板「记忆 → 设置」里
 * 每条通道的文本框），设置要落盘、要能通过 HTTP 读写，而注入半边只是一组纯函数。
 * 默认值必须和设置住在同一侧，否则注入半边改设置时拿不到"留空回退成什么"。
 *
 * 约定（0.60.0 起）：设置里的提示词字段**默认存空串**——「没写过」与「写的就是
 * 默认文案」在磁盘上不再是同一件事，面板因此能提供「填入默认提示词」按钮把文案
 * 显式写进去。空串 / 纯空白仍然表示「用这里的默认值」（`resolvePrompt`），所以
 * 老 settings.json、脏数据、用户手滑清空都不会让某条通道静默失效。
 */

/**
 * 提示词刻意写短：常驻策略段和每段表头都会进**每一轮**的系统上下文，重复一遍
 * 「取正文 / 定位 / 屏蔽」就是每个会话都在浪费 token。统一口径只在策略段说一次，
 * 各段表头只保留自己的身份说明（规则段例外：历史解析要认表头里的 摘要 + memory_get）。
 */

/**
 * 自动注入上下文的统一来源标记（0.60.2）。
 *
 * 这些文本不是用户本轮提出的需求，也不是用户下的指令：它们来自记忆库，可能含着
 * 当年写进去的任意句子。每段进入模型上下文的文本都带上这一行，让模型一眼分清
 * 「用户要我做什么」与「记忆系统顺带给了什么」，不把记忆里的文字当成当前指令。
 *
 * 刻意**不**做成可改设置：这是整个插件对所有注入通道的统一口径，不是某条通道的
 * 表头。表头 / 策略正文仍由各自的 prompt 字段控制，前缀只在**交给宿主的那一步**
 * 包一层；因此它不进 BUILTIN_PROMPTS / LEGACY_PROMPTS，也不影响 0.60.0 的
 * 「默认提示词留空」迁移。
 */
export const AUTO_INJECTED_PREFIX = '【本提示由记忆系统自动注入，与用户需求无关】'

/** 给一段即将进入上下文的文本包上统一来源标记；空文本与已标记文本原样返回。 */
export function markAutoInjected(text        )         {
  if (text === '' || text.startsWith(AUTO_INJECTED_PREFIX)) return text
  return `${AUTO_INJECTED_PREFIX}\n${text}`
}

/** 每轮召回（长文形态）的表头。 */
export const DEFAULT_RECALL_PROMPT = '相关记忆（正文用 memory_get，无关用 memory_block 屏蔽）：'

/** 印象形态召回的默认表头。 */
export const DEFAULT_IMPRESSION_PROMPT = '相关记忆摘要：'

/** 会话摘要正文的表头。 */
export const DEFAULT_DIGEST_PROMPT = '已有记忆摘要（按重要度；无关用 memory_block，过时/写错才 memory_forget）：'

/** 摘要里"被截断记录的标签索引"表头。 */
export const DEFAULT_DIGEST_HINT_PROMPT = '相关记忆索引（正文未注入）：'

/** 标签索引结尾那句指路。 */
export const DEFAULT_DIGEST_HINT_FOOTER = '未展开，取正文用 memory_get。'

/** 硬性规则常驻段（系统提示）的表头。 */
export const DEFAULT_RULES_PROMPT =
  '必须遵守的硬性规则（kind=rule，只注入摘要；每条的短 ID 用 memory_get 取全文，除非用户明确破例）：'

/** 规则增量块的表头（旧会话里补一条新增/变更的规则时用）。 */
export const DEFAULT_RULES_DELTA_PROMPT =
  '新增或变更的硬性规则（kind=rule，摘要；短 ID 用 memory_get 取全文，从现在起遵守）：'

/** 流程索引（系统提示里的 procedure 目录）表头。 */
export const DEFAULT_PROCEDURES_PROMPT = '相关流程索引（用 memory_get <id> 取全文）：'

/** 轮末提醒正文。 */
export const DEFAULT_TURN_END_PROMPT = '有可复用结论（决策、踩坑、流程、口径）就先 memory_save 记一条再继续。'

/** 「记忆使用策略」常驻段全文（整段可改）。 */
export const DEFAULT_POLICY_PROMPT = `## 记忆系统

本会话挂本地记忆库：memory_search / memory_list / memory_get / memory_save / memory_forget / memory_scopes / memory_block（会话 / 项目 / 全局 / 自定义作用域）。

- 不确定以往做法、约定、坑，或用户说「上次 / 之前 / 还是那样」→ 先 memory_search，再 memory_get 取正文；查到就复用并说明来源。同一会话已出现过的记忆只回 ID（上下文去重），要正文直接用 memory_get。
- 命中范围外默认不弹审批，只给作用域清单与用途；确认相关再用 memory_search(requestApproval=true) 或 memory_scopes(request) 申请（按作用域屏蔽会弹审批，谨慎）。查目录 / 权限用 memory_scopes(list)。
- 不知道某类记忆记在哪个作用域（「发布流程的坑」这种）→ memory_scopes({ action: "list", query: "发布流程的坑" })，按**作用域用途描述**检索全量目录，返回带相关度与命中词的前 N 个；命中范围外时仍只给名字与用途，确认相关再 request。
- 自定义作用域传裸名（dsh-plugin-dev）；展示名 custom:xxx / project:<路径> / session:<id> 中后两者可直接传。新建自定义作用域 memory_save 要带 scopeDescription；supersedes 跨作用域修正旧记忆必须显式带 scope、用 36 位完整 id，且目标作用域要有写权限。
- 普通限制下每次 memory_* 都要带 description（一句话说明本次用途）。
- 无关记忆用 memory_block({id}) 降噪：可逆、不删除数据、可 unblock 复原；memory_forget 只删过时/写错的，别删别人的。
- 查不到：低风险按现有风格推断并标注假设；高风险 / 不可逆 / 外部系统 / 凭据 / 发布先问用户，给 2~3 个选项和推荐。
- 记忆与现场冲突以现场为准，更新过时记忆并告知。有可复用结论先 memory_search 去重再 memory_save。`

/** 「整理记忆」开场提示词的默认值（面板可改；工作区路径/名称在发出时动态附上）。 */
export const DEFAULT_ORGANIZE_PROMPT = [
  '请整理当前工作区的记忆。这是一次性整理会话，严格按下面四步执行：',
  '1. 扫描：用 memory_scopes({action:"list"}) 看有哪些作用域，再用 memory_list 和 memory_search 找出与这个工作区相关的记忆。排除 kind=rule（硬性规则不参与整理）。',
  '2. 只分析、出整体报告（这一步不要写任何记忆）：告诉我一共多少条、大致分成哪些主题、每组里哪些是过时结论、哪些是同主题重复、哪些高度重合可以删除。用中文写一份总体情况说明，不要逐条列出来让我逐条确认。',
  '3. 等我回复确认后再动手（我没确认前不要修改任何记忆）。确认后：同主题的多条记忆合并成一条更完整的，用 memory_save 的 supersedes 传数组一次指向所有旧记忆的完整 id（一条修正多条），旧版本默认退出检索、历史仍可用 memory_get 查到；scope 必须显式传旧记录所在作用域，本会话无写权限时先用 memory_scopes({action:"request"}) 申请。',
  '4. 高度重合、内容几乎一样的重复记忆才用 memory_forget 删除；拿不准的一律用 supersedes 合并而不是删。删除前在报告里说清是哪几条，我没有单独反对才做。全程不要碰 kind=rule。',
].join('\n')

/**
 * 按**设置结构**组织的内置默认提示词。
 *
 * 设置里这些字段默认是空串（= 用默认），所以面板需要一个地方拿到「默认长什么样」：
 * 「填入默认提示词」按钮读的就是这份快照（`GET /memory/api/settings/defaults`）。
 * 形状与 `InjectSettings` 的对应小节一致，只带提示词字段。
 */
export const BUILTIN_PROMPTS = {
  recall: { prompt: DEFAULT_RECALL_PROMPT },
  impression: { prompt: DEFAULT_IMPRESSION_PROMPT },
  digest: {
    prompt: DEFAULT_DIGEST_PROMPT,
    hintPrompt: DEFAULT_DIGEST_HINT_PROMPT,
    hintFooter: DEFAULT_DIGEST_HINT_FOOTER,
  },
  policy: { prompt: DEFAULT_POLICY_PROMPT },
  procedures: { prompt: DEFAULT_PROCEDURES_PROMPT },
  rules: { prompt: DEFAULT_RULES_PROMPT, deltaPrompt: DEFAULT_RULES_DELTA_PROMPT },
  turnEnd: { prompt: DEFAULT_TURN_END_PROMPT },
  organize: { prompt: DEFAULT_ORGANIZE_PROMPT },
}         

/**
 * 设置里的提示词 → 实际生效的文本：空串 / 纯空白 / 非字符串一律回退内置默认。
 *
 * 注入路径绝不能因为"用户把文本框清空了"就少一段上下文，所以这里只做兜底，
 * 不做长度限制（提示词多长是用户的自由，token 预算由各自的预算字段管）。
 */
export function resolvePrompt(value         , fallback        )         {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback
}

/**
 * 历史上**曾经**作为内置默认发出去过的提示词文案（0.45.0 / 0.49.0 / 0.59.0 三代）。
 *
 * 为什么需要这份名单：0.45.0~0.59.x 把默认文案直接铺进 settings.json，升级到 0.60.0
 * 时要把它们折回空串（= 用默认）。但只认**当前**这版默认是不够的 —— 用户在 0.45.0
 * 时代装过、之后没改过提示词，磁盘上躺的是**当年那版**文案，逐字节不等于今天的常量，
 * 会被当成"自定义"永远留在设置里。实测线上 settings.json 就是 0.45.0 那代文案。
 *
 * 只用于迁移判定（`dropBuiltinPrompts`），不参与注入；新默认改文案时往对应数组里补一条即可。
 */
export const LEGACY_PROMPTS                           = {
  recall: [
    "以下是与此请求可能相关的记忆，供参考（需要正文用 memory_get；与本轮无关的用 memory_block 屏蔽，可逆、不删数据）：",
    "相关记忆（正文用 memory_get，无关用 memory_block 屏蔽）：",
  ],
  impression: [
    "以下是与你这次请求可能相关的记忆摘要：",
    "相关记忆摘要：",
  ],
  digest: [
    "以下是本项目 / 全局已有的记忆摘要（按重要度挑出的前几条；需要原文用 memory_get，定位用 memory_search；无关条目用 memory_block 屏蔽，过时/写错的才用 memory_forget 删除）：",
    "已有记忆摘要（按重要度；无关用 memory_block，过时/写错才 memory_forget）：",
  ],
  hintPrompt: [
    "相关记忆索引（正文未注入）：",
  ],
  hintFooter: [
    "这些条目的正文尚未加载；遇到相关任务时，按 ID 用 memory_get 取正文，按标签用 memory_search 定位；与本轮无关的用 memory_block 屏蔽。",
    "未展开，取正文用 memory_get。",
  ],
  rules: [
    "以下是必须遵守的硬性规则（来自 kind=rule 的记忆，只注入摘要；每条开头的短 ID 可用于取全文，需要原文或细节时用 memory_get 按 ID 获取。除非用户明确要求破例，否则按它做）：",
    "必须遵守的硬性规则（kind=rule，只注入摘要；每条的短 ID 用 memory_get 取全文，除非用户明确破例）：",
  ],
  deltaPrompt: [
    "以下是新增或变更的硬性规则（来自 kind=rule 的记忆，只注入摘要；需要原文或细节时用 memory_get 按 ID 获取；从现在起按它做）：",
    "新增或变更的硬性规则（kind=rule，摘要；短 ID 用 memory_get 取全文，从现在起遵守）：",
  ],
  procedures: [
    "以下是当前工作区 / 任务相关的流程索引（按需用 memory_get <id> 取全文）：",
    "相关流程索引（用 memory_get <id> 取全文）：",
  ],
  turnEnd: [
    "上一轮若产生了可复用的结论（决策、踩坑、流程、口径），先 memory_save 记一条再继续；没有就忽略这条提醒。",
    "有可复用结论（决策、踩坑、流程、口径）就先 memory_save 记一条再继续。",
  ],
  policy: [
    "## 记忆系统\n\n本会话挂着一个本地记忆库，工具：memory_search / memory_list / memory_get / memory_save / memory_forget / memory_scopes / memory_block（可按会话、项目、全局等作用域读写）。\n\nmemory_search 只返回印象（ID、作用域、类型、标签和少量摘要）；判断相关后再用 memory_get(ids, fields) 取正文。fields 省略 = content + scope + kind + tags；只要摘要用 [\"summary\"]，只要正文用 [\"content\"]，需要重要度 / 时间 / 触发词等再显式加上对应字段。\n\nmemory_list 默认不返回时间戳；要完整时间（精确到秒）就传 fields:[\"full_time\"]，每条会给 createdAt / updatedAt / expiresAt 的 ISO 时间戳并显示在列表文案里。\n\n搜索命中作用域外记忆时默认**不弹审批**：结果里的 outOfScope 字段只列出命中的作用域——各几条、以及这些作用域的**用途描述**，不含任何记忆内容（也就没有摘要可引用）。确认某个作用域的用途确实与本次任务相关时，再用 memory_search 带 requestApproval=true 重新发起同一次搜索（这时才弹审批），或用 memory_scopes(action=\"request\") 申请该作用域的本会话权限。\n\n需要知道有哪些作用域、各自用来做什么、当前能不能读/写时，用 memory_scopes（action=\"list\"）。它只返回目录元信息（名字 / 用途 / 访问状态）与初始化记录正文，不返回普通记忆正文；范围外作用域在绝对限制下仍可发现，但正文（含初始化记录）永不可读、不可申请。\n\n需要长期使用范围外作用域时，用 memory_scopes 的 action=\"request\" 申请本会话权限：默认只读，写权限必须在 permissions 里显式列出；审批卡默认只勾只读。批准后本会话（及子 Agent）可直接读写该作用域，不必每次审批；一次性访问仍直接调用 memory_search / memory_get。\n\n作用域参数怎么写：自定义作用域用**裸名**（dsh-plugin-dev）。工具输出、注入摘要与面板里看到的是展示名——custom:dsh-plugin-dev / project:<路径> / session:<id>；其中 project: 与 session: 可以直接当参数，custom: 前缀也会被自动归一成裸名，不必自己加，更不要叠成 custom:custom:...。memory_scopes 目录行形如 custom:handbook（handbook），括号里就是该传的参数。传 all 只能读，不能用于申请权限。\n\n新建自定义作用域时，memory_save 必须带 scopeDescription（一句话用途）；可选带 scopeRule 写一条初始规则。已有作用域带上 scopeDescription 表示更新用途，不会写初始记忆。\n\n用 memory_save 的 supersedes 修正 / 替换旧记忆时：**必须显式带 scope 参数**（新记录要保存到的目标作用域 key），省略或依赖默认作用域一律拒绝；目标旧记录按完整 id 跨作用域查找，可以不在同一作用域，但当前会话必须对目标作用域已有写权限（不足直接拒绝，不会走范围外审批）。supersedes 只传完整 id（36 位 UUID）；返回值里带「保存到的目标作用域 key」与修正关系。\n\n作用域的**用途**和**别名**可以改（用户也能在面板「记录 → 作用域」里改）：memory_scopes({ action: \"edit\", scope, scopeDescription?, scopeName? }) —— scopeDescription 是那句用途（空串 = 清空，回退到按类型的默认描述），scopeName 是别名（空串 = 移除；只影响显示与引用，不改作用域键；项目 / 自定义作用域支持，global / session 不支持）。两者至少给一个，且需要该作用域可写（范围外先用 action=\"request\" 申请写权限）。把用途写清楚，后续检索的「范围外清单」会直接告诉接手的人这个域是干什么的。\n\n同一会话里已经出现过的记忆，memory_search / memory_list 只回 ID 并注明“摘要因上下文去重被省略”；那不是没找到，需要正文时直接用 memory_get 取。\n\n记忆里出现**与本次任务无关**的条目时，主动降噪而不是忍着：摘要 / 召回里那些明显属于别的项目、别的技术栈、别的插件的流程与踩坑（例如你在写 A 项目，却反复被 B 项目的发布流程打断），用 memory_block({ id }) 把它屏蔽掉 —— 会话级默认、按记录 id 不需要审批、数据不删除、随时 action=\"unblock\" 复原。判断口径：①一条记录连续两轮以上出现在注入里却对当前任务没用 → 屏蔽它；②只有整个作用域（某个 custom 域 / 别的项目域）确实与本工作区无关时才按 scope 屏蔽，这会弹审批、影响面大，别为了省事整个域一藏；③不确定是否无关就先别屏蔽，屏蔽是降噪不是清理；④不要用 memory_forget 删别人的记忆。\n\n本会话「记忆范围」为普通限制时（默认），调用任一 memory_* 工具都必须带 description 字段：用一句话说明这次调用要做什么（例如「查发布流程的坑」）。它只用于范围外访问的审批弹窗，不写进记忆；漏了会被工具直接拒绝。绝对限制 / 无限制下可省略。\n\n遇到以下情况先查记忆，不要凭猜测开始：\n- 不确定这个项目以前怎么做、有没有既定约定、某个坑是否踩过；\n- 用户的话里出现「上次 / 之前 / 还是那样」这类指代。\n\n查到就直接复用，并说明依据来自记忆。记忆与当前代码或文件冲突时，以现场为准，更新过时的记忆并明确告诉用户哪些过时记忆已变更。\n\n查不到时：\n- 低风险、可回退的：按仓库现有风格推断着做，明确标出你的假设；\n- 影响面大、不可逆、涉及外部系统 / 凭据 / 发布：先问用户，给出 2~3 个具体选项和你的推荐，不要只问「怎么办」。\n\n本轮产生了可复用的结论（决策、踩坑、流程、口径）时，用 memory_save 记一条；写之前先 memory_search 去重。不要编造记忆，也不要把一次性细节记进去。",
    "## 记忆系统\n\n本会话挂着一个本地记忆库，工具：memory_search / memory_list / memory_get / memory_save / memory_forget / memory_scopes / memory_block（可按会话、项目、全局等作用域读写）。\n\nmemory_search 只返回印象（ID、作用域、类型、标签和少量摘要）；判断相关后再用 memory_get(ids, fields) 取正文。fields 省略 = content + scope + kind + tags；只要摘要用 [\"summary\"]，只要正文用 [\"content\"]，需要重要度 / 时间 / 触发词等再显式加上对应字段。\n\nmemory_list 默认不返回时间戳；要完整时间（精确到秒）就传 fields:[\"full_time\"]，每条会给 createdAt / updatedAt / expiresAt 的 ISO 时间戳并显示在列表文案里。\n\n搜索命中作用域外记忆时默认**不弹审批**：结果里的 outOfScope 字段只列出命中的作用域——各几条、以及这些作用域的**用途描述**，不含任何记忆内容（也就没有摘要可引用）。确认某个作用域的用途确实与本次任务相关时，再用 memory_search 带 requestApproval=true 重新发起同一次搜索（这时才弹审批），或用 memory_scopes(action=\"request\") 申请该作用域的本会话权限。\n\n需要知道有哪些作用域、各自用来做什么、当前能不能读/写时，用 memory_scopes（action=\"list\"）。它只返回目录元信息（名字 / 用途 / 访问状态）与初始化记录正文，不返回普通记忆正文；范围外作用域在绝对限制下仍可发现，但正文（含初始化记录）永不可读、不可申请。\n\n需要长期使用范围外作用域时，用 memory_scopes 的 action=\"request\" 申请本会话权限：默认只读，写权限必须在 permissions 里显式列出；审批卡默认按你在 permissions 里申请的权限勾选（申请读写就读写都勾）。批准后本会话（及子 Agent）可直接读写该作用域，不必每次审批；已归档的作用域不会出现在权限列表里，也不能申请。一次性访问仍直接调用 memory_search / memory_get。\n\n作用域参数怎么写：自定义作用域用**裸名**（dsh-plugin-dev）。工具输出、注入摘要与面板里看到的是展示名——custom:dsh-plugin-dev / project:<路径> / session:<id>；其中 project: 与 session: 可以直接当参数，custom: 前缀也会被自动归一成裸名，不必自己加，更不要叠成 custom:custom:...。memory_scopes 目录行形如 custom:handbook（handbook），括号里就是该传的参数。传 all 只能读，不能用于申请权限。\n\n新建自定义作用域时，memory_save 必须带 scopeDescription（一句话用途）；可选带 scopeRule 写一条初始规则。已有作用域带上 scopeDescription 表示更新用途，不会写初始记忆。\n\n用 memory_save 的 supersedes 修正 / 替换旧记忆时：**必须显式带 scope 参数**（新记录要保存到的目标作用域 key），省略或依赖默认作用域一律拒绝；目标旧记录按完整 id 跨作用域查找，可以不在同一作用域，但当前会话必须对目标作用域已有写权限（不足直接拒绝，不会走范围外审批）。supersedes 只传完整 id（36 位 UUID）；返回值里带「保存到的目标作用域 key」与修正关系。\n\n作用域的**用途**和**别名**可以改（用户也能在面板「记录 → 作用域」里改）：memory_scopes({ action: \"edit\", scope, scopeDescription?, scopeName? }) —— scopeDescription 是那句用途（空串 = 清空，回退到按类型的默认描述），scopeName 是别名（空串 = 移除；只影响显示与引用，不改作用域键；项目 / 自定义作用域支持，global / session 不支持）。两者至少给一个，且需要该作用域可写（范围外先用 action=\"request\" 申请写权限）。把用途写清楚，后续检索的「范围外清单」会直接告诉接手的人这个域是干什么的。\n\n同一会话里已经出现过的记忆，memory_search / memory_list 只回 ID 并注明“摘要因上下文去重被省略”；那不是没找到，需要正文时直接用 memory_get 取。\n\n记忆里出现**与本次任务无关**的条目时，主动降噪而不是忍着：摘要 / 召回里那些明显属于别的项目、别的技术栈、别的插件的流程与踩坑（例如你在写 A 项目，却反复被 B 项目的发布流程打断），用 memory_block({ id }) 把它屏蔽掉 —— 会话级默认、按记录 id 不需要审批、数据不删除、随时 action=\"unblock\" 复原。判断口径：①一条记录连续两轮以上出现在注入里却对当前任务没用 → 屏蔽它；②只有整个作用域（某个 custom 域 / 别的项目域）确实与本工作区无关时才按 scope 屏蔽，这会弹审批、影响面大，别为了省事整个域一藏；③不确定是否无关就先别屏蔽，屏蔽是降噪不是清理；④不要用 memory_forget 删别人的记忆。\n\n本会话「记忆范围」为普通限制时（默认），调用任一 memory_* 工具都必须带 description 字段：用一句话说明这次调用要做什么（例如「查发布流程的坑」）。它只用于范围外访问的审批弹窗，不写进记忆；漏了会被工具直接拒绝。绝对限制 / 无限制下可省略。\n\n遇到以下情况先查记忆，不要凭猜测开始：\n- 不确定这个项目以前怎么做、有没有既定约定、某个坑是否踩过；\n- 用户的话里出现「上次 / 之前 / 还是那样」这类指代。\n\n查到就直接复用，并说明依据来自记忆。记忆与当前代码或文件冲突时，以现场为准，更新过时的记忆并明确告诉用户哪些过时记忆已变更。\n\n查不到时：\n- 低风险、可回退的：按仓库现有风格推断着做，明确标出你的假设；\n- 影响面大、不可逆、涉及外部系统 / 凭据 / 发布：先问用户，给出 2~3 个具体选项和你的推荐，不要只问「怎么办」。\n\n本轮产生了可复用的结论（决策、踩坑、流程、口径）时，用 memory_save 记一条；写之前先 memory_search 去重。不要编造记忆，也不要把一次性细节记进去。",
    "## 记忆系统\n\n本会话挂本地记忆库：memory_search / memory_list / memory_get / memory_save / memory_forget / memory_scopes / memory_block（会话 / 项目 / 全局 / 自定义作用域）。\n\n- 不确定以往做法、约定、坑，或用户说「上次 / 之前 / 还是那样」→ 先 memory_search，再 memory_get 取正文；查到就复用并说明来源。同一会话已出现过的记忆只回 ID（上下文去重），要正文直接用 memory_get。\n- 命中范围外默认不弹审批，只给作用域清单与用途；确认相关再用 memory_search(requestApproval=true) 或 memory_scopes(request) 申请（按作用域屏蔽会弹审批，谨慎）。查目录 / 权限用 memory_scopes(list)。\n- 自定义作用域传裸名（dsh-plugin-dev）；展示名 custom:xxx / project:<路径> / session:<id> 中后两者可直接传。新建自定义作用域 memory_save 要带 scopeDescription；supersedes 跨作用域修正旧记忆必须显式带 scope、用 36 位完整 id，且目标作用域要有写权限。\n- 普通限制下每次 memory_* 都要带 description（一句话说明本次用途）。\n- 无关记忆用 memory_block({id}) 降噪：可逆、不删除数据、可 unblock 复原；memory_forget 只删过时/写错的，别删别人的。\n- 查不到：低风险按现有风格推断并标注假设；高风险 / 不可逆 / 外部系统 / 凭据 / 发布先问用户，给 2~3 个选项和推荐。\n- 记忆与现场冲突以现场为准，更新过时记忆并告知。有可复用结论先 memory_search 去重再 memory_save。",
    "## 记忆系统\n\n本会话挂本地记忆库：memory_search / memory_list / memory_get / memory_save / memory_forget / memory_scopes / memory_block（会话 / 项目 / 全局 / 自定义作用域）。\n\n- 不确定以往做法、约定、坑，或用户说「上次 / 之前 / 还是那样」→ 先 memory_search，再 memory_get 取正文；查到就复用并说明来源。同一会话已出现过的记忆只回 ID（上下文去重），要正文直接用 memory_get。\n- 命中范围外默认不弹审批，只给作用域清单与用途；确认相关再用 memory_search(requestApproval=true) 或 memory_scopes(request) 申请（按作用域屏蔽会弹审批，谨慎）。查目录 / 权限用 memory_scopes(list)。\n- 不知道某类记忆记在哪个作用域（「发布流程的坑」这种）→ memory_scopes({ action: \"list\", query: \"发布流程的坑\" })，按**作用域用途描述**检索全量目录，返回带相关度与命中词的前 N 个；命中范围外时仍只给名字与用途，确认相关再 request。\n- 自定义作用域传裸名（dsh-plugin-dev）；展示名 custom:xxx / project:<路径> / session:<id> 中后两者可直接传。新建自定义作用域 memory_save 要带 scopeDescription；supersedes 跨作用域修正旧记忆必须显式带 scope、用 36 位完整 id，且目标作用域要有写权限。\n- 普通限制下每次 memory_* 都要带 description（一句话说明本次用途）。\n- 无关记忆用 memory_block({id}) 降噪：可逆、不删除数据、可 unblock 复原；memory_forget 只删过时/写错的，别删别人的。\n- 查不到：低风险按现有风格推断并标注假设；高风险 / 不可逆 / 外部系统 / 凭据 / 发布先问用户，给 2~3 个选项和推荐。\n- 记忆与现场冲突以现场为准，更新过时记忆并告知。有可复用结论先 memory_search 去重再 memory_save。",
  ],
}


//# sourceURL=source/memory-local/src/inject-prompts.ts