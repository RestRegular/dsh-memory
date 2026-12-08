/**
 * 注入相关的运行时设置 —— 面板「记忆 → 设置」里能开关的那些东西。
 *
 * 为什么放在 provider 侧:设置要落盘(进程重启后还在)、要能通过面板 HTTP
 * 接口读写,而注入半边只是一组纯函数 + 一个 pre-step 监听器。所以 provider
 * 负责存与发事件,注入半边只负责"每步读一次"。
 *
 * 0.45.0 起：每条会往上下文里注入文本的通道都带一个可改的**提示词**字段
 * (`prompt` / `deltaPrompt` / `hintPrompt` / `hintFooter`)。
 *
 * 0.60.0 起：这些字段**默认存空串**——「没写过」与「写的就是默认文案」在磁盘上
 * 不再是同一件事。内置默认文案集中在 `inject-prompts.ts`（另有 `BUILTIN_PROMPTS`
 * 按通道组织一份，面板「填入默认提示词」按钮读它），注入时由 `resolvePrompt`
 * 把空串折成默认值，所以清空不会让某条通道静默失效。
 */
export { DEFAULT_ORGANIZE_PROMPT } from './inject-prompts.js'

import { BUILTIN_PROMPTS, LEGACY_PROMPTS } from './inject-prompts.js'

                                 
                  
              
                     
                                    
                
 

                                 
                  
                 
              
                     
                                
                    
                   
                      
                            
                
                            
                    
                                           
                    
 

                                     
                                                     
                  
               
                                                       
                
 

                                 
                           
                  
                                   
                
 

/** 状态型记忆(kind=state)的默认有效期。过期后默认隐藏,但 memory_get 仍可取。 */
                                
                                            
               
 

/** 流程索引:系统提示里按当前工作区/触发词列出的 procedure 目录。 */
                                     
                  
                  
                     
                                 
                
 

                                
                                           
                  
                  
                     
     
                                      
                                      
                                     
     
                
                              
                
                              
                     
 

/**
 * 自动召回的“模式”就是一组**标签**。工具调用的 name / description / 参数
 * 命中任一标签时触发一次定向召回;失败调用则始终用 description 触发。
 * 标签来自用户的记忆数据(如 release / database / credentials),可在设置里增删,
 * 不需要写正则,也不只服务发布部署。
 */
                                     
                  
                                        
                             
                                        
                       
                                  
                
                            
                        
 

/** 默认触发标签:覆盖发布、部署、数据库、凭据、破坏性操作、依赖、远程等域。 */
export const DEFAULT_AUTO_RECALL_TAGS           = [
  'release', 'publish', 'deploy', 'deployment', 'rollback', 'restore', 'backup',
  'database', 'migration', 'migrate', 'schema', 'credentials', 'credential', 'auth', 'token',
  'secret', 'login', 'permission', 'security', 'destructive', 'delete', 'drop', 'truncate',
  'install', 'upgrade', 'network', 'ssh', 'server', 'git', 'push', 'github', 'npm',
  'devcred', 'docker', 'kubectl', 'terraform', 'production', 'prod',
  '发布', '推送', '部署', '回滚', '恢复', '备份', '数据库', '迁移', '凭据', '认证',
  '权限', '安全', '删除', '清空', '安装', '升级', '网络', '服务器', '生产',
]



                                  
                                           
                  
     
          
                                   
                                                      
     
                          
                                      
                        
                                 
                
 

/** 界面:是否在左侧栏「插件」下方显示记忆入口(点击在主界面打开面板)。 */
                                  
                  
 

/** 「整理记忆」工作区菜单打开的新会话开场提示词（面板「设置」页可改）。 */
                                   
                
 

                                 
                        
                        
                                
                        
                      
                                
                      
                                
                          
                          
                            
 

export const DEFAULT_STATE_TTL_MS = 7 * 86_400_000

/**
 * 设置里存的提示词文本：**原样保留**，只有「非字符串 / 纯空白」折成空串。
 *
 * 为什么不再在这里折成内置默认（0.60.0）：折了就等于「没写过」与「写的就是默认」
 * 在磁盘上同一形态，面板永远判断不出某个字段是不是还在吃默认值，也就做不出
 * 「填入默认提示词」这个动作。空串表示「用默认」，注入时由 `resolvePrompt` 折。
 */
const promptText = (value         )         => (typeof value === 'string' && value.trim() !== '' ? value : '')

/**
 * 设置里的**出厂值**：提示词字段一律空串（= 用内置默认）。
 *
 * 为什么不是把默认文案直接铺进设置（0.60.0 的口径变更）：
 *   - 「没写过」与「写的就是默认文案」在磁盘上区分不开，用户永远无法判断这条通道
 *     是他自己写的还是我们给的，改默认也不会传播到已经落盘的 settings.json；
 *   - 面板需要一个「填入默认提示词」的动作，它得有一份**没被写过**的干净状态作为
 *     起点，否则点了按钮只是把默认再写一遍，看不出差别。
 * 注入路径完全不受影响：`resolvePrompt` 把空串折成默认，清空不会让通道静默失效。
 */
export const defaultInjectSettings                 = {
  recall: {
    enabled: true, topK: 5, tokenBudget: 500,
    prompt: '',
  },
  digest: {
    enabled: true, topK: 8, tokenBudget: 800, hintBudget: 160, hintMaxItems: 6,
    prompt: '',
    hintPrompt: '',
    hintFooter: '',
  },
  impression: { enabled: true, chars: 120, prompt: '' },
  policy: { enabled: true, prompt: '' },
  state: { ttlMs: DEFAULT_STATE_TTL_MS },
  procedures: { enabled: true, maxItems: 10, tokenBudget: 500, prompt: '' },
  rules: {
    enabled: true, maxItems: 10, tokenBudget: 300, delta: true,
    prompt: '',
    deltaPrompt: '',
  },
  autoRecall: {
    enabled: true,
    useToolDescription: true,
    maxQueryChars: 240,
    tags: DEFAULT_AUTO_RECALL_TAGS,
    useMemoryTags: true,
  },
  turnEnd: { enabled: false, mode: 'always', checkLastCalls: 5, prompt: '' },
  sidebar: { enabled: false },
  organize: { prompt: '' },
}

const clampInt = (value         , min        , max        , fallback        )         => {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

const bool = (value         , fallback         )          =>
  typeof value === 'boolean' ? value : fallback

/**
 * 0.60.0 迁移：把「内容恰好是某代内置默认」的提示词字段折回空串。
 *
 * 0.45.0~0.59.x 会把内置默认文案直接铺进 settings.json，于是升级上来的用户每个
 * 提示词框里都躺着一份"看起来像自己写的"默认文案，永远分不清哪些是他改过的。
 *
 * 判定面同时覆盖**当前**默认与 `LEGACY_PROMPTS` 里历代发出去过的默认 —— 只认当前这版
 * 是不够的：0.45.0 时代装、之后没改过提示词的机器，磁盘上躺的是当年那版文案（实测线上
 * settings.json 就是这样，policy 段 2807 字符，逐字节不等于今天的 998 字符版），
 * 只比对当前默认的话它会被当成"自定义"永远留在设置里。
 * 折的判据是**逐字节相等**（这种值不可能是用户改出来的），其余原样保留。
 */
export function dropBuiltinPrompts(settings                )                 {
  const clean = (value        , channel        , current        )         => {
    if (value === current) return ''
    const legacy = LEGACY_PROMPTS[channel]
    return Array.isArray(legacy) && legacy.includes(value) ? '' : value
  }
  const next                 = {
    ...settings,
    recall: { ...settings.recall, prompt: clean(settings.recall.prompt, 'recall', BUILTIN_PROMPTS.recall.prompt) },
    impression: { ...settings.impression, prompt: clean(settings.impression.prompt, 'impression', BUILTIN_PROMPTS.impression.prompt) },
    digest: {
      ...settings.digest,
      prompt: clean(settings.digest.prompt, 'digest', BUILTIN_PROMPTS.digest.prompt),
      hintPrompt: clean(settings.digest.hintPrompt, 'hintPrompt', BUILTIN_PROMPTS.digest.hintPrompt),
      hintFooter: clean(settings.digest.hintFooter, 'hintFooter', BUILTIN_PROMPTS.digest.hintFooter),
    },
    policy: { ...settings.policy, prompt: clean(settings.policy.prompt, 'policy', BUILTIN_PROMPTS.policy.prompt) },
    procedures: { ...settings.procedures, prompt: clean(settings.procedures.prompt, 'procedures', BUILTIN_PROMPTS.procedures.prompt) },
    rules: {
      ...settings.rules,
      prompt: clean(settings.rules.prompt, 'rules', BUILTIN_PROMPTS.rules.prompt),
      deltaPrompt: clean(settings.rules.deltaPrompt, 'deltaPrompt', BUILTIN_PROMPTS.rules.deltaPrompt),
    },
    turnEnd: { ...settings.turnEnd, prompt: clean(settings.turnEnd.prompt, 'turnEnd', BUILTIN_PROMPTS.turnEnd.prompt) },
    organize: { ...settings.organize, prompt: clean(settings.organize.prompt, 'organize', BUILTIN_PROMPTS.organize.prompt) },
  }
  // 没有字段真的被折时返回**原对象**：调用方靠身份比较判断"要不要写回磁盘"。
  const prompts = (value                )           => [
    value.recall.prompt, value.impression.prompt, value.digest.prompt, value.digest.hintPrompt,
    value.digest.hintFooter, value.policy.prompt, value.procedures.prompt, value.rules.prompt,
    value.rules.deltaPrompt, value.turnEnd.prompt, value.organize.prompt,
  ]
  const before = prompts(settings)
  const after = prompts(next)
  return before.every((value, i) => value === after[i]) ? settings : next
}

/** 容错读取:未知字段忽略、越界值夹紧,配置/面板发来脏数据也不该把注入搞崩。 */
export function normalizeInjectSettings(raw         , base                 = defaultInjectSettings)                 {
  let r = (raw && typeof raw === 'object' ? raw : {})                           
  // 0.5.x 的 inject 小节只有 enabled / topK / tokenBudget(召回),继续认它们。
  const legacy = r                                                                
  if (legacy.enabled !== undefined || legacy.topK !== undefined || legacy.tokenBudget !== undefined) {
    r = {
      ...r,
      recall: {
        ...(legacy.enabled !== undefined ? { enabled: legacy.enabled } : {}),
        ...(legacy.topK !== undefined ? { topK: legacy.topK } : {}),
        ...(legacy.tokenBudget !== undefined ? { tokenBudget: legacy.tokenBudget } : {}),
        ...((r.recall && typeof r.recall === 'object' ? r.recall : {})                           ),
      },
    }
  }
  const section = (key                      )                          => {
    const value = r[key]
    return (value && typeof value === 'object' ? value : {})                           
  }
  const recall = section('recall')
  const digest = section('digest')
  const impression = section('impression')
  const policy = section('policy')
  const state = section('state')
  const procedures = section('procedures')
  const rules = section('rules')
  const autoRecall = section('autoRecall')
  const turnEnd = section('turnEnd')
  const sidebar = section('sidebar')
  const organize = section('organize')
  // 兼容方案里的 `inject.stateTtlMs` 写法;新配置统一放到 state.ttlMs。
  const legacyStateTtl = (r                            ).stateTtlMs
  const stateTtlInput = state.ttlMs ?? legacyStateTtl
  const rawTags = Array.isArray(autoRecall.tags) ? autoRecall.tags : base.autoRecall.tags
  const normalizedTags           = []
  const seenTags = new Set        ()
  for (const raw of rawTags.slice(0, 60)) {
    if (typeof raw !== 'string') continue
    const tag = raw.trim()
    if (tag === '') continue
    const key = tag.toLowerCase()
    if (seenTags.has(key)) continue
    seenTags.add(key)
    normalizedTags.push(tag)
  }
  return {
    recall: {
      enabled: bool(recall.enabled, base.recall.enabled),
      topK: clampInt(recall.topK, 1, 20, base.recall.topK),
      tokenBudget: clampInt(recall.tokenBudget, 50, 4000, base.recall.tokenBudget),
      prompt: promptText(recall.prompt),
    },
    digest: {
      enabled: bool(digest.enabled, base.digest.enabled),
      topK: clampInt(digest.topK, 1, 30, base.digest.topK),
      tokenBudget: clampInt(digest.tokenBudget, 50, 4000, base.digest.tokenBudget),
      hintBudget: clampInt(digest.hintBudget, 30, 1000, base.digest.hintBudget),
      hintMaxItems: clampInt(digest.hintMaxItems, 1, 30, base.digest.hintMaxItems),
      prompt: promptText(digest.prompt),
      hintPrompt: promptText(digest.hintPrompt),
      hintFooter: promptText(digest.hintFooter),
    },
    impression: {
      enabled: bool(impression.enabled, base.impression.enabled),
      chars: clampInt(impression.chars, 40, 800, base.impression.chars),
      prompt: promptText(impression.prompt),
    },
    policy: {
      enabled: bool(policy.enabled, base.policy.enabled),
      prompt: promptText(policy.prompt),
    },
    state: {
      ttlMs: clampInt(stateTtlInput, 60_000, 365 * 86_400_000, base.state.ttlMs),
    },
    procedures: {
      enabled: bool(procedures.enabled, base.procedures.enabled),
      maxItems: clampInt(procedures.maxItems, 1, 30, base.procedures.maxItems),
      tokenBudget: clampInt(procedures.tokenBudget, 50, 4000, base.procedures.tokenBudget),
      prompt: promptText(procedures.prompt),
    },
    rules: {
      enabled: bool(rules.enabled, base.rules.enabled),
      maxItems: clampInt(rules.maxItems, 1, 40, base.rules.maxItems),
      tokenBudget: clampInt(rules.tokenBudget, 50, 4000, base.rules.tokenBudget),
      delta: bool(rules.delta, base.rules.delta),
      prompt: promptText(rules.prompt),
      deltaPrompt: promptText(rules.deltaPrompt),
    },
    autoRecall: {
      enabled: bool(autoRecall.enabled, base.autoRecall.enabled),
      useToolDescription: bool(autoRecall.useToolDescription, base.autoRecall.useToolDescription),
      maxQueryChars: clampInt(autoRecall.maxQueryChars, 40, 500, base.autoRecall.maxQueryChars),
      tags: normalizedTags,
      useMemoryTags: bool(autoRecall.useMemoryTags, base.autoRecall.useMemoryTags),
    },
    turnEnd: {
      enabled: bool(turnEnd.enabled, base.turnEnd.enabled),
      mode: turnEnd.mode === 'smart' ? 'smart' : 'always',
      checkLastCalls: clampInt(turnEnd.checkLastCalls, 1, 50, base.turnEnd.checkLastCalls),
      prompt: promptText(turnEnd.prompt),
    },
    sidebar: { enabled: bool(sidebar.enabled, base.sidebar.enabled) },
    organize: { prompt: promptText(organize.prompt) },
  }
}

/** 把面板发来的补丁合并进当前设置(只认已知字段,其余忽略)。 */
export function mergeInjectSettings(current                , patch         )                 {
  const p = (patch && typeof patch === 'object' ? patch : {})                           
  const merged                          = { ...current }
  for (const key of Object.keys(defaultInjectSettings)                               ) {
    if (p[key] && typeof p[key] === 'object') merged[key] = { ...current[key], ...(p[key]                           ) }
  }
  return normalizeInjectSettings(merged, current)
}


//# sourceURL=source/memory-local/src/inject-settings.ts