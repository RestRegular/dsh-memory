/**
 * 作用域检索：把「作用域用途描述」当作文档来排序（0.59.0）。
 *
 * 为什么需要它：作用域目录有几百个（大量是归档会话），`memory_scopes list` 只能按
 * 范围内 / 条数 / 更新时间排 —— Agent 想知道「发布流程的坑记在哪个域」时，唯一的
 * 办法是把整个目录读进上下文再自己找。用户写的那句用途（`scopeDescription`）本来就是
 * 为这个目的存在的，所以这里直接拿它当检索字段。
 *
 * 为什么是纯词法而不是向量：
 *   - 目录规模是**几百条短文档**（每条用途几十个字），一次全量嵌入在 CPU 上是秒级，
 *     而目录工具是交互路径；短文档之间的语义区分度也远不如长记忆正文，向量的收益
 *     抵不上这次等待；
 *   - 纯函数没有后端依赖：向量服务没装、正在下载、熔断中，检索都照常工作；
 *   - 结果可解释：命中的是哪几个词能直接回给模型看，模型据此判断要不要申请权限。
 *
 * 词法之外补了一层**同义词扩展**（`SYNONYM_GROUPS`）：这是「语义」在这里的落点 ——
 * 用户说「发版」而用途写的是「发布」、说「踩坑」而写的是「问题」，靠 bigram 是撞不上的。
 * 扩展词的权重低于原词（`SYNONYM_WEIGHT`），且**只有同义词命中**时需要过更高的门槛
 * （`SYNONYM_ONLY_FLOOR`），避免"沾一点边"的域把真正的目标挤下去。
 */
import { buildStats, hasStrongHit, lexicalScore, tokenize } from './scoring.js'

/** 参与检索的一行：就是目录条目里与"这个域干什么"有关的字段。 */
                                 
               
               
                      
                
                  
                    
                  
 

                                 
               
                             
               
                                            
                   
                                                     
                      
 

                                    
                        
                        
               
                 
 

/**
 * 同义词组：组内任意成员命中，其余成员按扩展权重参与打分。
 *
 * 只放**这个插件语境里真的会互相替代**的说法（发布 / 发版 / 上线、坑 / 问题 / 报错）。
 * 刻意不收单字：单字扩展会把「坑」扩散到「坑道」「水坑」这类无关词上，而 CJK 单字
 * 本来就已经被 `hasStrongHit` 判为弱命中。
 */
const SYNONYM_GROUPS                                 = [
  ['发布', '发版', '上线', 'release', 'publish'],
  ['坑', '踩坑', '问题', '报错', '故障', '错误', 'bug'],
  ['流程', '步骤', '工作流', 'procedure', 'workflow'],
  ['记忆', '记忆库', '记忆系统', 'memory'],
  ['权限', '授权', '审批', 'grant', 'approval'],
  ['面板', '界面', '客户端', 'panel', 'ui'],
  ['测试', '用例', '单测', 'test'],
  ['插件', 'plugin', '扩展', 'bundle'],
  ['部署', 'deploy', '安装', 'install'],
  ['构建', '打包', '编译', 'build'],
  ['检索', '搜索', '召回', '查询', 'search'],
  ['向量', '嵌入', '向量化', 'embedding'],
  ['归档', 'archive', '冻结'],
  ['屏蔽', 'block', '隐藏', '降噪'],
  ['规则', '硬性规则', 'rule'],
  ['版本', '版本号', 'version', 'semver'],
  ['提交', 'commit', 'git'],
  ['推送', 'push', '上传'],
  ['配置', '设置', 'config', 'settings'],
  ['钩子', '脚本', 'hook'],
  ['迁移', '移动', 'move'],
  ['导入', '导出', 'import', 'export'],
  ['作用域', 'scope', '域'],
]

/** 扩展词权重：低于原词，避免同义扩展盖过真正的字面命中。 */
const SYNONYM_WEIGHT = 0.55

/** 整串查询原样出现在文档里（如用途里就写着「发布流程」）的加成。 */
const PHRASE_BONUS = 0.35

/** 有强命中（拉丁词 / CJK bigram）时的相关度门槛。 */
const STRONG_FLOOR = 0.1
/** 只有弱命中（CJK 单字）时的门槛：与记忆检索的 REAL_HIT_FLOOR 同一口径。 */
const WEAK_FLOOR = 0.25
/** 原词全不命中、只靠同义词命中时的门槛：必须大部分同义词都对上。 */
const SYNONYM_ONLY_FLOOR = 0.5

/** 渲染里最多列几个命中词。 */
const MAX_MATCHED = 6

/** token → 同义词 token（不含自己）。启动时按组展开一次。 */
const SYNONYMS                        = (() => {
  const map = new Map                  ()
  for (const group of SYNONYM_GROUPS) {
    // 组员先过一遍 tokenize：'发布' → ['发','布','发布']，只要长度 ≥ 2 的 token，
    // 这样匹配的就是检索时真正会出现的形状（拉丁词是小写整词）。
    const members = new Set        ()
    for (const raw of group) {
      for (const token of tokenize(raw)) if (token.length >= 2) members.add(token)
    }
    for (const member of members) {
      const others = [...members].filter((item) => item !== member)
      const existing = map.get(member)
      if (existing === undefined) map.set(member, others)
      else for (const other of others) if (!existing.includes(other)) existing.push(other)
    }
  }
  return map
})()

/**
 * 作用域键本身也是可检索文本：`project:D:\repositories\dsh-memory` 里的
 * `dsh-memory`、自定义域的裸名 `dsh-plugin-dev`，都是用户/模型最可能直接说出口的词。
 */
function scopeWords(scope        )         {
  return scope.split(/[^a-zA-Z0-9\u3400-\u4dbf\u4e00-\u9fff]+/u).filter((part) => part !== '').join(' ')
}

/** 一个作用域的检索文本：别名 + 用途 + 作用域键里的词。 */
function docText(doc                )         {
  return [doc.name ?? '', doc.description ?? '', scopeWords(doc.scope)].filter((part) => part !== '').join(' ')
}

/** 把查询词展开成同义词（只保留长度 ≥ 2 的 token，与 `hasStrongHit` 同口径）。 */
function expand(tokens                   )           {
  const out           = []
  const seen = new Set(tokens)
  for (const token of tokens) {
    for (const synonym of SYNONYMS.get(token) ?? []) {
      if (seen.has(synonym)) continue
      seen.add(synonym)
      out.push(synonym)
    }
  }
  return out
}

/** 文档里真实出现的命中词，按出现位置排序（渲染时读起来更自然）。 */
function matchedTerms(primary                   , expanded                   , docTokens             , text        )           {
  const hits           = []
  for (const token of primary) if (docTokens.has(token) && !hits.includes(token)) hits.push(token)
  for (const token of expanded) if (docTokens.has(token) && !hits.includes(token)) hits.push(token)
  // 单字命中读起来像噪音（「的」「域」），能只列双字以上就只列双字以上。
  const strong = hits.filter((token) => token.length >= 2)
  const chosen = strong.length > 0 ? strong : hits
  return chosen
    .map((token) => ({ token, at: text.indexOf(token) }))
    .sort((a, b) => (a.at < 0 ? Number.MAX_SAFE_INTEGER : a.at) - (b.at < 0 ? Number.MAX_SAFE_INTEGER : b.at))
    .slice(0, MAX_MATCHED)
    .map((item) => item.token)
}

/**
 * 同义覆盖度：**按查询词**算，而不是按展开后那一大堆词的整体占比。
 *
 * 为什么必须按查询词：「部署」的同义组有 [部署, deploy, 安装, install]，文档里只写了
 * 「安装」—— 按整体占比算只有 1/4，被门槛砍掉；按查询词算就是 1/1 = 满分，这才是
 * 用户的意思（"我找部署相关的域，写着安装的那个就是"）。
 *
 * 权重用查询词自己的 IDF：与 `lexicalScore` 同口径，常见的查询词（「作用域」）不该
 * 因为同义扩展就把整个目录捞起来。
 */
function synonymCoverage(
  primary                   ,
  docTokens             ,
  stats                               ,
)         {
  let hit = 0
  let total = 0
  for (const token of primary) {
    const group = SYNONYMS.get(token)
    if (group === undefined) continue
    const idf = Math.log(1 + stats.n / (1 + (stats.df.get(token) ?? 0)))
    total += idf
    if (group.some((synonym) => docTokens.has(synonym))) hit += idf
  }
  return total === 0 ? 0 : hit / total
}

/** 保留三位小数：输出与断言都稳定，不随浮点误差抖动。 */
function round(value        )         {
  return Math.round(value * 1000) / 1000
}

/**
 * 按用途描述检索作用域，返回按相关度排序的命中。
 *
 * 排序口径（从重到轻）：相关度 → 范围内优先 → 条数多的优先 → 最近更新的优先 → 键名。
 * 「范围内优先」只在相关度**完全相同**时生效：用户问的是"哪个域相关"，不是"我能读哪个"。
 */
export function searchScopes(
  query        ,
  docs                           ,
  opts                     = {},
)                    {
  const text = query.trim()
  if (text === '' || docs.length === 0) return { hits: [], total: 0, omitted: 0 }
  const primary = [...new Set(tokenize(text))]
  if (primary.length === 0) return { hits: [], total: 0, omitted: 0 }
  const expanded = expand(primary)

  const texts = docs.map((doc) => docText(doc))
  const tokenSets = texts.map((value) => new Set(tokenize(value)))
  // IDF 在**整个目录**上统计：这样「作用域」「记忆」这类几乎每条用途都有的词自动降权，
  // 「发布」「归档」这类区分度高的词自动升权，不需要任何人工词表。
  const stats = buildStats(tokenSets)

  const phrase = text.toLowerCase()
  const scored                                                      = []
  for (let i = 0; i < docs.length; i++) {
    const docTokens = tokenSets[i] 
    const lex = lexicalScore(primary, docTokens, stats)
    const coverage = synonymCoverage(primary, docTokens, stats)
    // 原词命中是主证据，同义覆盖度是补充证据（权重更低：它只说明"可能相关"）。
    const score = lex + SYNONYM_WEIGHT * coverage * (lex > 0 ? 0.5 : 1)
    if (score <= 0) continue
    if (lex > 0) {
      // 有字面命中时按强弱分档：只靠 CJK 单字撞上的要高得多的分数才算命中。
      if (!hasStrongHit(primary, docTokens) && score < WEAK_FLOOR) continue
      if (hasStrongHit(primary, docTokens) && score < STRONG_FLOOR) continue
    } else if (coverage < SYNONYM_ONLY_FLOOR) continue
    const bonus = phrase.length >= 2 && texts[i] .toLowerCase().includes(phrase) ? PHRASE_BONUS : 0
    const doc = docs[i] 
    scored.push({
      doc,
      hit: {
        scope: doc.scope,
        score: round(score + bonus),
        matched: matchedTerms(primary, expanded, docTokens, texts[i] ),
        synonymOnly: lex === 0,
      },
    })
  }

  scored.sort((a, b) => b.hit.score - a.hit.score
    || Number(b.doc.inScope) - Number(a.doc.inScope)
    || (b.doc.records ?? 0) - (a.doc.records ?? 0)
    || (b.doc.updatedAt ?? 0) - (a.doc.updatedAt ?? 0)
    || a.hit.scope.localeCompare(b.hit.scope))

  const limit = opts.limit !== undefined ? Math.max(1, opts.limit) : scored.length
  return {
    hits: scored.slice(0, limit).map((item) => item.hit),
    total: scored.length,
    omitted: Math.max(0, scored.length - limit),
  }
}


//# sourceURL=source/memory-local/src/scope-search.ts