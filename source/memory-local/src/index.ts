/**
 * dsh-memory-local — local JSONL provider for the DSH memory service.
 *
 * This entry is intentionally cordis-free so unit tests and standalone tools
 * run without the harness. The Cordis wiring (Service subclass, effects,
 * plugin apply) lives in ./apply.ts and is only loaded inside DSH.
 */
import type {
  MemoryHit,
  MemoryListInput,
  MemoryQuery,
  MemoryRecord,
  MemorySaveInput,
  MemoryScope,
  MemoryServiceApi,
} from 'dsh-memory'
import { MemoryStore, newId, normalizeSupersedes, scopeFileName, supersedesOf, type ScopeStore, type SupersedesValue } from './store.ts'
import { resolveTimeWindow, withinTimeWindow } from './time-filter.ts'
import {
  canonicalWorkspacePath,
  defaultScopeDescription,
  isAbsoluteWorkspacePath,
  isCustomScope,
  normalizeScopeInput,
  normalizeScopeKey,
  projectScopeIdentity,
  resolveCurrentScopes,
  scopeKind,
  scopeTier,
  WORKSPACE_PREFIX,
  writeScopeForDefault,
  type ScopeKey,
} from './scope.ts'
import { workspaceOwner, type WorkspaceRegistry } from './workspace.ts'
import { ScopeNames } from './scope-names.ts'
import {
  SessionVisibilityStore,
  cleanVisibilityRules,
  type SessionVisibilityConfig,
  type VisibilityLevel,
  type VisibilityRule,
} from './session-visibility.ts'
import { WorkspaceBindingsStore } from './workspace-bindings.ts'
import {
  MemoryBlocksStore,
  blockMatchesRecord,
  type BlockLevel,
  type MemoryBlock,
} from './blocks.ts'
import { ScopeArchiveStore, type ScopeArchiveEntry } from './scope-archive.ts'
import { SessionGrantsStore, type GrantPermission, type ScopeGrant } from './grants.ts'
import { DelegationCapStore, type DelegationCap, type ScopeCapEntry } from './delegation-cap.ts'
import { ApprovalAuditStore, type ApprovalAuditEvent, type ApprovalMode } from './approval-audit.ts'
import {
  DEFAULT_HOOK_SETTINGS,
  HOOK_CALL_LOG_MAX,
  HOOK_PHASES,
  HookStore,
  describeOutcomes,
  hashHookCode,
  hookNeedsApproval,
  runHookCode,
  runHooks,
  type HookCallRecord,
  type HookOutcome,
  type HookPhase,
  type HookRecord,
  type HookSaveInput,
  type HookSettings,
} from './hooks.ts'
import {
  authorize as authorizeAccess,
  type AccessContext,
  type AccessDecision,
  type AccessRequest,
} from './authorize.ts'
import {
  MAX_SCOPE_DESCRIPTION_CHARS,
  ScopeMetaStore,
  type ScopeMeta,
  type ScopeOrigin,
} from './scope-meta.ts'
import { dropBuiltinPrompts, mergeInjectSettings, normalizeInjectSettings, type InjectSettings } from './inject-settings.ts'
import { buildStats, lexicalScore, recordScore, tokenize, cosine, normalizeInPlace, hasStrongHit } from './scoring.ts'
import { EmbedClient } from './embed.ts'
import { DailyBudget, blendScores, rerank, type LlmInvoke, type RerankConfig } from './rerank.ts'
import { RerankCache } from './rerank-cache.ts'
import { scanSecrets, redactSecrets } from './secrets.ts'
import { EmbedServerManager, type EmbedServerConfig, type EmbedServerState } from './embed-server.ts'
import { VectorInstaller, detectInstalled, installPaths, type InstallProgress } from './embed-install.ts'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import {
  DEFAULT_MODEL_ID,
  EMBEDDING_MODELS,
  findModel,
  findVariant,
  type PoolingKind,
} from './models.ts'
import { probeHardware, type HostHardware, type RuntimeFlavor } from './hardware.ts'
import { pickFlavor, recommendModel } from './recommend.ts'

/**
 * 一条权限变更（授予 / 撤销）。面板改名「记忆权限」后，工具授予与面板撤销
 * 都通过它进入注入链路，Agent 下一轮就能看到自己的权限边界变了。
 */
export interface PermissionNoticeChange {
  event: 'granted' | 'revoked'
  scope: string
  permissions: GrantPermission[]
  by: 'agent' | 'user'
}

/** 注入半边要的权限快照：本次变更 + 当前有效授权。 */
export interface PermissionNoticeView {
  changes: PermissionNoticeChange[]
  grants: ScopeGrant[]
}

/** Recursive byte count; 0 for anything unreadable. */
function pathSize(path: string): number {
  try {
    const st = statSync(path)
    if (!st.isDirectory()) return st.size
    let total = 0
    for (const entry of readdirSync(path)) total += pathSize(join(path, entry))
    return total
  } catch {
    return 0
  }
}

/** True when `child` is `parent` or lives under it (both resolved). */
function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export interface MemoryLocalConfig {
  /** auto：有环境的工作区按 ID；path：升级期间保留旧路径语义。 */
  workspaceIdentity?: 'auto' | 'path'
  /** Store root directory. Created if missing. */
  storeDir?: string
  /**
   * 作用域开关。`global` / `project` / `session` 是布尔(关掉后对应 scope 的**写**一律
   * SCOPE_DISABLED);`custom` 既接受布尔(兼容简写)也接受 `{ enabled, max }`。
   */
  scopes?: {
    global?: boolean
    project?: boolean
    session?: boolean
    custom?: boolean | { enabled?: boolean; max?: number }
  }
  retrieval?: {
    topK?: number
    recallN?: number
    /** Lexical floor for global-scope candidates. */
    globalThreshold?: number
    /** Lexical floor for project-scope candidates (more permissive than global). */
    projectThreshold?: number
    recencyHalfLifeDays?: number
    vector?: {
      enabled?: boolean
      endpoint?: string
      /** 请求里的模型名 + 向量边车身份头的一半。不配 preset 时也用它去清单里找。 */
      model?: string
      dims?: number
      /**
       * 一键安装/托管用哪个模型:清单里的 id(见 models.ts)。不给时按 `model` 字符串
       * 去清单里找,找不到就用内置默认(bge-m3)。
       */
      preset?: string
      /** 量化档位 id(q4_k_m / q8_0 / f16 …);不给用该模型的默认档。 */
      variant?: string
      /** 完全自定义的 GGUF(清单里没有的模型):直连 URL + 维度。 */
      customModel?: {
        url: string
        /** 落盘文件名;不给就从 URL 末段取。 */
        file?: string
        dims: number
        pooling?: PoolingKind
        bytes?: number
        /** 备用下载源(按序回退);不给只用 url。 */
        sources?: string[]
      }
      /** llama.cpp 的 --pooling;不给则用清单里该模型的值('auto' = 不传,由元数据决定)。 */
      pooling?: PoolingKind
      /** 运行时风味:'auto' 按探测到的硬件选,'cpu' 表示纯 CPU(不传 -ngl)。 */
      flavor?: RuntimeFlavor | 'auto'
      /** 传给 llama-server 的 -ngl(卸载到显卡的层数);不给时 GPU 风味用 99。 */
      gpuLayers?: number
      /** Interactive (search-query) budget — keep tight. */
      timeoutMs?: number
      /** Budget for embedding one full record at save time. */
      writeTimeoutMs?: number
      /** Budget for a backfill batch; full record contents are much slower. */
      backfillTimeoutMs?: number
      /** Character ceiling per backfill batch, so one call stays bounded. */
      backfillMaxChars?: number
      minScore?: number
      backfillBatchSize?: number
      /** Manage the llama-server process lifecycle (spawn on start, stop on exit). */
      spawn?: EmbedServerConfig
      /**
       * Where the panel's one-click installer puts llama.cpp + the GGML model.
       * Defaults to the store's parent directory (so the layout is
       * `<root>/llamacpp/llama-server*` + `<root>/models/*.gguf`, matching a
       * hand-made install). Existing files there are adopted automatically —
       * nothing is ever downloaded unless the user clicks the button.
       */
      autoInstall?: {
        dir?: string
        /**
         * Reuse the machine's `gh auth login` session when neither GITHUB_TOKEN
         * nor GH_TOKEN is set. Anonymous GitHub API quota is 60/hour counted
         * per egress IP (issue #5), while an authenticated call gets 5000/hour —
         * most developers already have gh logged in, so this removes the manual
         * step. Set false to force anonymous requests. Default: true.
         */
        useGhCliToken?: boolean
        /**
         * Model download URLs tried in order. Defaults to hf-mirror →
         * ModelScope → huggingface.co: the official host is unreachable from
         * mainland China, and the first two serve the identical GGUF.
         */
        modelSources?: string[]
      }
    }
    llm?: Partial<RerankConfig>
  }
  limits?: { maxRecordsPerScope?: number; maxRecordChars?: number }
  /** Secret handling (design §11). Default: refuse obvious credentials. */
  secrets?: { mode?: 'refuse' | 'redact'; enabled?: boolean }
  /**
   * 记忆钩子（0.35.0）：规则记忆附带的校验/解析脚本。
   * 默认开启；`requireApproval` 默认 true —— 带代码的规则首次保存要用户批准一次。
   */
  hooks?: Partial<HookSettings> | boolean
}

export interface ResolvedConfig {
  storeDir: string
  globalEnabled: boolean
  projectEnabled: boolean
  /** 会话 scope 开关(scopes.session,默认 true)。关掉后写路径回退到 project。 */
  sessionEnabled: boolean
  /** 自定义 scope 开关(scopes.custom.enabled,默认 true)。 */
  customEnabled: boolean
  /** 自定义 scope 数量上限(scopes.custom.max,默认 200)。 */
  customMaxScopes: number
  topK: number
  recallN: number
  globalThreshold: number
  projectThreshold: number
  halfLifeDays: number
  vector: {
    enabled: boolean
    /** true when the user actually pointed us at a backend (endpoint and/or spawn) */
    configured: boolean
    endpointConfigured: boolean
    spawnConfigured: boolean
    /** Where the panel's one-click installer puts (or already found) a backend. */
    installRoot: string
    /** Model URLs the installer tries in order (undefined → built-in fallbacks). */
    installModelSources?: string[]
    /**
     * 复用本机 gh CLI 登录态（默认 true）。面板只读这个值做提示，不碰凭据本身。
     */
    installUseGhCliToken: boolean
    /** 一键安装用的模型(文件名 + 体积 + 源),由 preset / customModel 解析而来。 */
    installModel: { file: string; bytes?: number; sources?: string[] }
    /** 清单里的模型 id 与档位 id(自定义模型时为 'custom')。 */
    presetId: string
    variantId: string
    modelLabel: string
    /** llama.cpp 的 --pooling(最终值;'auto' 表示不传该参数)。 */
    pooling: PoolingKind
    /** 运行时风味;'auto' 表示等硬件探测结果(面板/安装时解析)。 */
    flavor: RuntimeFlavor | 'auto'
    /** 卸载到显卡的层数(0 = 纯 CPU)。 */
    gpuLayers: number
    /** 有些模型必须给查询/文档加前缀(nomic、e5),这里带着走。 */
    queryPrefix?: string
    documentPrefix?: string
    endpoint: string
    model: string
    dims: number
    timeoutMs: number
    writeTimeoutMs: number
    backfillTimeoutMs: number
    backfillMaxChars: number
    minScore: number
    backfillBatchSize: number
    spawn: EmbedServerConfig
  }
  llm: RerankConfig
  maxRecordsPerScope: number
  maxRecordChars: number
  secrets: { enabled: boolean; mode: 'refuse' | 'redact' }
}

/** vector 配置节的类型别名,给下面的模型解析helpers 用。 */
type VectorConfigInput = NonNullable<NonNullable<MemoryLocalConfig['retrieval']>['vector']>

/** 面板可以在安装时临时指定的模型选择。 */
export interface ModelOverride {
  preset?: string
  variant?: string
  custom?: { url: string; file?: string; dims: number; pooling?: PoolingKind; bytes?: number; sources?: string[] }
  flavor?: RuntimeFlavor | 'auto'
}

/**
 * 「面板选过什么」的记忆,落在安装目录里(<installRoot>/selected-model.json)。
 *
 * 为什么需要它:面板没法改写 profile 配置,而"选了模型 → 重启后配置又指回老模型"
 * 会让装好的模型认不出来。这里是**低于配置**的一层记忆:配置里写了 preset/customModel
 * 就听配置的,没写才用这份。
 */
export const MODEL_STATE_FILE = 'selected-model.json'

interface ModelState {
  presetId?: string
  variantId?: string
  customModel?: ModelOverride['custom']
  flavor?: RuntimeFlavor | 'auto'
}

function readModelState(root: string): ModelState | null {
  try {
    const text = readFileSync(join(root, MODEL_STATE_FILE), 'utf8')
    const parsed = JSON.parse(text) as ModelState
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writeModelState(root: string, state: ModelState): void {
  try {
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, MODEL_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  } catch {
    // 记不住不影响本次安装;下次面板仍会显示配置文件里的选择。
  }
}

/** 系统语言(用来判断"中文优先");拿不到就当英文环境。 */
function safeLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || 'en'
  } catch {
    return 'en'
  }
}

/** 该模型某个档位的体积(不指定档位时用默认档),用于清单展示与磁盘校验。 */
function variantBytes(model: { variants: Array<{ id: string; bytes: number; isDefault?: boolean }> }, variantId?: string): number {
  const variant = variantId !== undefined ? model.variants.find((v) => v.id === variantId) : undefined
  return (variant ?? model.variants.find((v) => v.isDefault) ?? model.variants[0]!).bytes
}

interface ModelSelection {
  presetId: string
  variantId: string
  label: string
  file: string
  bytes?: number
  sources: string[]
  dims: number
  pooling: PoolingKind
  /** 请求里用的模型名(身份头的一半);显式配了 model 就听配置的。 */
  modelName: string
  queryPrefix?: string
  documentPrefix?: string
  flavor?: RuntimeFlavor | 'auto'
}

/**
 * 把配置里的模型选择解析成安装器要的形态(文件名 / 体积 / 源 / 维度 / pooling / 前缀)。
 *
 * 优先级:customModel(完全自定义) → preset(清单 id) → 用 `model` 字符串去清单里找
 * → 内置默认(bge-m3 Q4_K_M,与老行为逐字一致)。
 * 认不出的 `model` 字符串**不改身份**(请求与边车仍用它),只是安装器退回默认模型 ——
 * 用户指向云端/自建服务时本来就该只写 endpoint + model + dims。
 */
function resolveModelSelection(v: VectorConfigInput, root?: string): ModelSelection {
  const state = root !== undefined ? readModelState(root) : null
  const custom = v.customModel ?? state?.customModel
  if (custom !== undefined) {
    let file = custom.file
    if (file === undefined || file === '') {
      try {
        file = basename(new URL(custom.url).pathname) || 'custom-model.gguf'
      } catch {
        file = 'custom-model.gguf'
      }
    }
    return {
      presetId: 'custom',
      variantId: 'custom',
      label: file,
      file,
      ...(custom.bytes !== undefined ? { bytes: custom.bytes } : {}),
      sources: custom.sources ?? [custom.url],
      dims: custom.dims,
      pooling: custom.pooling ?? 'auto',
      modelName: v.model ?? file.replace(/\.gguf$/i, ''),
      ...(v.flavor ?? state?.flavor ? { flavor: v.flavor ?? state?.flavor } : {}),
    }
  }
  // 配置 > 面板的记忆 > 用 model 字符串去清单里找 > 内置默认。
  const presetId = v.preset
    ?? state?.presetId
    ?? (findModel(v.model) !== undefined ? v.model as string : DEFAULT_MODEL_ID)
  const model = findModel(presetId) ?? findModel(DEFAULT_MODEL_ID)!
  const variant = findVariant(model, v.variant ?? state?.variantId)
  return {
    presetId: model.id,
    variantId: variant.id,
    label: `${model.label} · ${variant.label}`,
    file: variant.file,
    bytes: variant.bytes,
    sources: [...variant.sources],
    dims: model.dims,
    pooling: model.pooling,
    modelName: v.model ?? model.id,
    ...(model.queryPrefix !== undefined ? { queryPrefix: model.queryPrefix } : {}),
    ...(model.documentPrefix !== undefined ? { documentPrefix: model.documentPrefix } : {}),
    ...(v.flavor ?? state?.flavor ? { flavor: v.flavor ?? state?.flavor } : {}),
  }
}

/**
 * 接管已装好的后端时,spawn 该用哪个模型文件。
 *
 * 坑:换模型时 `spawn.model` 可能还留着**上一个**模型的路径(显式配置或上次 adopt
 * 写进去的),而 dims/pooling 已经跟着新模型变了 —— 那会启动一个"模型与参数不匹配"
 * 的服务,而且不报错,只是检索质量悄悄变差。所以只有"配置的模型就是当前选中的那个"
 * 才沿用它,否则一律用刚落盘的那份。
 */
export function pickSpawnModel(currentFile: string, configuredModel: string | undefined, installedModel: string): string {
  if (configuredModel !== undefined && basename(configuredModel) === currentFile) return configuredModel
  return installedModel
}

export function resolveConfig(config: MemoryLocalConfig = {}): ResolvedConfig {
  const v = config.retrieval?.vector ?? {}
  // Do not touch an embedding backend the user never asked for: pointing at the
  // stock localhost endpoint on a machine that has nothing listening means
  // failed embeds, a tripped breaker and scary log lines for a feature that is
  // optional. Vector retrieval is therefore opt-in by CONFIGURATION — writing
  // `endpoint` (any OpenAI-compatible service), configuring `spawn`, or having
  // the panel's installer put a backend on disk implies intent; an explicit
  // `enabled` always wins.
  const storeDir = config.storeDir ?? '.dsh-memory'
  // Installer target: explicit config → that directory; explicit storeDir →
  // its parent (so a hand-made `<root>/llamacpp` + `<root>/models` layout is
  // recognised as-is); otherwise a stable per-user directory under ~/.dsh.
  const installRoot = v.autoInstall?.dir
    ?? (config.storeDir !== undefined ? dirname(resolve(storeDir)) : join(homedir(), '.dsh', 'memory-vector'))
  // 模型选择:自定义 → 显式 preset → 用 model 字符串去清单里找 → 内置默认。
  // 这一步必须在 detectInstalled 之前:安装判据是「exe + **所选模型的**文件」。
  const selection = resolveModelSelection(v, installRoot)
  const installed = detectInstalled(installRoot, selection.file)
  const endpointConfigured = v.endpoint !== undefined
  // A configured spawn path that no longer exists (plugin uninstalled the
  // backend, or the user moved it) must not count as configured: that would
  // leave the panel showing a managed server that can never start, instead of
  // offering the download button again.
  const spawnExe = v.spawn?.exe
  const spawnExeUsable = spawnExe === undefined || spawnExe === '' || existsSync(spawnExe)
  const spawnConfigured = ((v.spawn?.enabled === true || (spawnExe ?? '') !== '') && spawnExeUsable) || installed !== null
  const configured = endpointConfigured || spawnConfigured
  const vectorEnabled = v.enabled ?? configured
  const flavor = selection.flavor ?? 'cpu'
  // scopes.custom 既可能是布尔(简写)也可能是对象 —— 两种都要认,旧配置(只有
  // global/project 两个布尔)当然照常工作。
  const customCfg = config.scopes?.custom
  const customEnabled = typeof customCfg === 'boolean' ? customCfg : (customCfg?.enabled ?? true)
  const customMax = typeof customCfg === 'object' && customCfg !== null && typeof customCfg.max === 'number'
    ? customCfg.max
    : 200
  return {
    storeDir,
    globalEnabled: config.scopes?.global ?? true,
    projectEnabled: config.scopes?.project ?? true,
    sessionEnabled: config.scopes?.session ?? true,
    customEnabled,
    customMaxScopes: customMax,
    topK: config.retrieval?.topK ?? 5,
    recallN: config.retrieval?.recallN ?? 30,
    globalThreshold: config.retrieval?.globalThreshold ?? 0.12,
    projectThreshold: config.retrieval?.projectThreshold ?? 0.1,
    halfLifeDays: config.retrieval?.recencyHalfLifeDays ?? 30,
    vector: {
      enabled: vectorEnabled,
      configured,
      endpointConfigured,
      spawnConfigured,
      installRoot,
      ...(v.autoInstall?.modelSources ? { installModelSources: v.autoInstall.modelSources } : {}),
      installUseGhCliToken: v.autoInstall?.useGhCliToken ?? true,
      installModel: {
        file: selection.file,
        ...(selection.bytes !== undefined ? { bytes: selection.bytes } : {}),
        ...(selection.sources.length > 0 ? { sources: selection.sources } : {}),
      },
      presetId: selection.presetId,
      variantId: selection.variantId,
      modelLabel: selection.label,
      pooling: v.pooling ?? selection.pooling,
      flavor,
      gpuLayers: v.gpuLayers ?? (flavor === 'cpu' || flavor === 'auto' ? 0 : 99),
      ...(selection.queryPrefix !== undefined ? { queryPrefix: selection.queryPrefix } : {}),
      ...(selection.documentPrefix !== undefined ? { documentPrefix: selection.documentPrefix } : {}),
      endpoint: v.endpoint ?? 'http://127.0.0.1:8078/v1/embeddings',
      model: v.model ?? selection.modelName,
      dims: v.dims ?? selection.dims,
      timeoutMs: v.timeoutMs ?? 300,
      // Full contents are orders of magnitude slower than a short query on CPU
      // (measured 3143ms for three ~600-char records), so write/backfill paths
      // get their own generous budgets instead of the interactive 300ms.
      writeTimeoutMs: v.writeTimeoutMs ?? 10_000,
      backfillTimeoutMs: v.backfillTimeoutMs ?? 30_000,
      backfillMaxChars: v.backfillMaxChars ?? 8_000,
      // BGE CLS baseline noise floor measured ~0.42 on unrelated pairs
      minScore: v.minScore ?? 0.5,
      backfillBatchSize: v.backfillBatchSize ?? 32,
      // Port defaults to the one in the embeddings endpoint so the two can never
      // drift apart; opt-in (enabled:false) keeps dev/test runs from spawning.
      // A backend the panel installed (or a hand-made one at installRoot) is
      // adopted as the spawn target when the user configured no explicit paths.
      spawn: {
        ...(v.spawn ?? {}),
        enabled: v.spawn?.enabled ?? installed !== null,
        ...(installed
          ? {
              exe: v.spawn?.exe ?? installed.exe,
              model: v.spawn?.model ?? installed.model,
              cwd: v.spawn?.cwd ?? installed.cwd,
              logFile: v.spawn?.logFile ?? installed.logFile,
            }
          : {}),
        // 模型自带 pooling 与 GPU 层数:llama-server 拿不到就是错的检索结果,
        // 所以跟着所选模型一起传下去(extraArgs 仍在最后,可覆盖)。
        pooling: v.pooling ?? selection.pooling,
        gpuLayers: v.gpuLayers ?? (flavor === 'cpu' || flavor === 'auto' ? 0 : 99),
        port: v.spawn?.port ?? portOf(v.endpoint ?? 'http://127.0.0.1:8078/v1/embeddings') ?? 8078,
      },
    },
    llm: {
      enabled: config.retrieval?.llm?.enabled ?? false,
      provider: config.retrieval?.llm?.provider ?? '',
      model: config.retrieval?.llm?.model ?? '',
      timeoutMs: config.retrieval?.llm?.timeoutMs ?? 1500,
      dailyBudgetTokens: config.retrieval?.llm?.dailyBudgetTokens ?? 200_000,
      weight: config.retrieval?.llm?.weight ?? 0.6,
      topN: config.retrieval?.llm?.topN ?? 10,
    },
    maxRecordsPerScope: config.limits?.maxRecordsPerScope ?? 2000,
    maxRecordChars: config.limits?.maxRecordChars ?? 4000,
    secrets: {
      enabled: config.secrets?.enabled ?? true,
      mode: config.secrets?.mode ?? 'refuse',
    },
  }
}

/** 面板语义检索的一次结果:排序规则与 memory_search 相同,但不写访问计数。 */
export interface PanelSearchHit {
  record: MemoryRecord
  score: number
}

export interface PanelSearchResult {
  hits: PanelSearchHit[]
  /** `vector` = 向量通道真的参与了排序;`lexical` = 只有词法通道(面板要如实标注)。 */
  mode: 'vector' | 'lexical'
  /** mode 为 lexical 时,为什么没有走向量。 */
  reason?: 'vector-disabled' | 'no-vectors' | 'no-records' | 'embed-failed'
  /** 参与检索的记录里,有多少条已有向量 / 总条数。 */
  embedded: number
  total: number
}

/**
 * 生效中的可见域(已剔除被 scope 开关禁用的项)。
 *
 * 0.20.0 起**永远有值**:没有显式覆盖时返回默认策略 ——
 * 「当前会话 + 当前项目 + global」+ 普通限制。`source` 说明这份策略从哪来:
 *   - `explicit`  = 本会话自己保存过可见范围;
 *   - `inherited` = 沿 parentSession 链继承来的显式范围;
 *   - `default`   = 没有显式覆盖,用的默认策略。
 * 工具层用 `source === 'default'` 区分"默认普通限制"(普通检索不主动把范围外
 * 也搜一遍)与"用户显式设的普通限制"。
 */
export interface VisibilityPolicyView {
  level: VisibilityLevel
  scopes: VisibilityRule[]
  source: 'explicit' | 'inherited' | 'default'
}

/**
 * 目录工具（memory_scopes list）的一行：作用域的“身份证 + 当前访问状态”。
 *
 * 0.24.0 起目录可见与正文可读是两件事：
 *   - `absolute` 下范围外作用域仍列出名字/用途（`accessStatus='restricted'`），
 *     但 `readable/writable` 恒为 false，`canRequest*` 也恒为 false —— absolute
 *     没有任何审批放行路径；
 *   - `normal` 下范围外可申请，`canRequest*` 才是 true；
 *   - 自定义作用域开关关闭时整个条目不出现（不是 `unavailable`）。
 */
export interface ScopeCatalogEntry {
  scope: MemoryScope
  name?: string
  description?: string
  origin: ScopeOrigin
  /** 仅范围内返回：范围外的作用域条数会泄露“有没有内容”。 */
  records?: number
  inScope: boolean
  readable: boolean
  writable: boolean
  canRequestRead: boolean
  canRequestWrite: boolean
  accessStatus: 'default' | 'read-only' | 'read-write' | 'restricted' | 'unavailable' | 'archived'
  updatedAt: number
  /**
   * 0.30.0：该会话作用域在宿主里已归档。归档只冻结读写（记忆与数据都保留），
   * 不改变目录可见性；恢复会话后自动复原。
   */
  archived?: boolean
  /**
   * 归档来源（0.32.0）：`session` = 宿主会话已归档（恢复会话即复原）；
   * `project` = 用户归档的项目作用域（面板里解除，或工作区重新加入时自动复原）。
   */
  archivedKind?: 'session' | 'project'
  /**
   * 0.32.0：这个作用域被 Agent 主动屏蔽（会话级或工作区级）。屏蔽不删数据、
   * 不改可见域，只是不再进入检索 / 注入 / 统计；解除后立刻复原。
   */
  blocked?: boolean
  /** 屏蔽的作用层级（`blocked=true` 时给出）。 */
  blockedLevel?: BlockLevel
  /**
   * 初始化记录正文（0.24.0 / D5）。**只在 normal / none 下返回**；absolute 下
   * 连初始正文也不返回（目录可见、正文不可读的硬边界）。每条最多 3 条、截断。
   */
  initialRecords?: Array<{ id: string; kind: string; content: string; truncated?: boolean }>
  /**
   * 0.59.0：`description` 是人写的还是按类型补的默认描述。
   *
   * 用途检索（`memory_scopes list + query`）**只用 custom 那份**：默认描述是四类各一句
   * 模板，几百个 session / project 域的文字完全一样，让它参与检索等于"命中一个就等于
   * 命中整类"（实测 534 个作用域的目录里，查「记忆作用域权限」会被 511 个 session 域
   * 的默认描述灌满）。没写过用途的域仍然出现在全量目录里，只是不靠模板文案被搜出来。
   */
  descriptionSource?: 'custom' | 'default'
}

/** 范围外访问的动作(读取 / 写入 / 删除);审批浮层按它换文案。 */
export type VisibilityAction = 'read' | 'write' | 'delete'

/** 一条"范围外"命中:给审批浮层展示的完整快照(不落盘,进程内存)。 */
export interface VisibilityApprovalItem {
  id: string
  scope: string
  kind: string
  content: string
  tags: string[]
  importance: number
  updatedAt: number
  /** 为什么需要审批:整个作用域不在可见域里,还是只是类型不在允许列表里。 */
  reason: 'scope' | 'kind' | 'hook'
  /** grant 审批模式下，这一条代表的作用域权限（read / write）。 */
  grantPermission?: GrantPermission
}

export interface VisibilityApprovalView {
  id: string
  sessionId: string
  tool: string
  /** 这次范围外访问是读、写还是删(浮层按它换文案)。 */
  action: VisibilityAction
  /** Agent 的查询关键词 / 语句(id 列表或作用域名)。 */
  query: string
  /** 模型为这次调用写的用途说明(0.22.0;普通限制下工具层强制提供)。 */
  description?: string
  /**
   * 审批类型：缺省 / `records` = 记忆条目照常；`grant` = 作用域权限申请
   * （每条 item 代表一个 scope + 权限，允许后写入会话 grants）；`block` = 屏蔽
   * 请求（0.32.0，按作用域 / 工作区级 / 规则，允许后写入屏蔽文件）。
   */
  mode?: ApprovalMode
  items: VisibilityApprovalItem[]
  createdAt: number
  expiresAt: number
}

/**
 * 侧边栏「阻塞提醒」用的轻量待审批快照(0.25.14)。
 *
 * 客户端要模仿宿主 approval / question 的传播方式：把「某会话正在等用户审批」
 * 发布成宿主 `uiSession` 的 pending interaction，侧边栏才会显示黄点。这个轮询
 * 只需要审批的身份与会话，**不需要条目正文** —— 正文仍由完整 `/approvals` 接口
 * 按会话取，避免每 1.5 秒把几十 KB 的条目内容传到客户端。
 */
export interface VisibilityApprovalPresence {
  id: string
  sessionId: string
  tool: string
  action: VisibilityAction
  mode?: ApprovalMode
  createdAt: number
  expiresAt: number
}

/** 一次审批的结局:允许(可只允许其中几条) / 拒绝 / 超时。 */
export type VisibilityApprovalOutcome = 'allowed-once' | 'rejected' | 'timeout'

/** 一条作用域权限申请的处理结果（0.24.0 / D3）。 */
export type ScopeGrantRequestStatus =
  | 'granted'
  | 'already-allowed'
  | 'already-granted'
  | 'not-requestable'
  | 'unavailable'
  | 'denied'
  | 'timeout'
  | 'approval-unavailable'

export interface ScopeGrantRequestItemResult {
  scope: MemoryScope
  permission: GrantPermission
  status: ScopeGrantRequestStatus
  /** not-requestable 时给出授权引擎的原因（absolute / read-disabled / scope-disabled…）。 */
  reason?: string
}

export interface ScopeGrantRequestResult {
  results: ScopeGrantRequestItemResult[]
  outcome?: VisibilityApprovalOutcome | 'unavailable'
  /** 0.51.1：用户拒绝时填写的原因（可选），回给模型说明真实拒绝理由。 */
  reason?: string
  /** 本次真正新写入 / 合并的会话授权。 */
  grants: ScopeGrant[]
}

// ---------------------------------------------------------------- 子代理授权（0.48.0）

/** 一个作用域上当前有效的权限（来自可见域规则或 grant）。 */
export interface EffectiveScopePermission {
  scope: MemoryScope
  permissions: GrantPermission[]
  /** 权限来自哪里：可见域默认 / 显式规则 / grant。 */
  source: 'policy' | 'grant'
}

/** 子代理创建时 memory_scopes 声明的一项。 */
export interface SubagentScopeRequest {
  scope: string
  permissions: readonly GrantPermission[]
}

/** 把子代理申请拆成「父已有权限（直接放行）」和「超出父权限（需审批）」两部分。 */
export interface SubagentGrantPlan {
  /** 父会话当前有效权限全集（用于子集校验与审批提示）。 */
  parentPermissions: EffectiveScopePermission[]
  /** 落在父权限子集内、可以直接给子代理的项。 */
  within: ScopeCapEntry[]
  /** 超出父权限、需要用户 / 父代理批准的项。 */
  beyond: ScopeCapEntry[]
}

export interface SubagentGrantCommitResult {
  /** 写到子会话自己的 grant 文件里的授权。 */
  childGrants: ScopeGrant[]
  /** 若 retainInParent=true，同时写到父会话的 grant。 */
  parentGrants: ScopeGrant[]
  /** 子会话最终可继承的授权上限。 */
  cap: DelegationCap
}

/**
 * 审批结论(0.21.0)。`allowedIds` 省略 = 本次请求的所有条目都允许;
 * 用户在审批卡里逐条勾选时只带被勾选的条目 id。
 */
export interface VisibilityApprovalAnswer {
  outcome: VisibilityApprovalOutcome
  allowedIds?: string[]
  /** 用户拒绝时填写的原因（0.50.0，可选）；允许 / 超时 / 中止时不带。 */
  reason?: string
}

/**
 * 把审批答复归一成对象形态（0.32.0）。
 *
 * `requestOutOfScope` 是可以被测试 / 外部实现替换的注入点，历史上允许直接返回
 * 裸字符串（`'allowed-once'` / `'rejected'` / `'timeout'`）。新代码一律按对象读取，
 * 但为了让老实现继续工作，这里统一折一次。
 */
/** 拒绝原因的清洗：只收字符串、压空白、截到 500 字；空串视为没有。 */
function normalizedApprovalReason(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const text = raw.replace(/\s+/g, ' ').trim().slice(0, 500)
  return text === '' ? undefined : text
}

export function normalizeApprovalAnswer(raw: unknown): VisibilityApprovalAnswer {
  if (typeof raw === 'string') {
    const outcome: VisibilityApprovalOutcome = raw === 'allowed-once' || raw === 'rejected' || raw === 'timeout'
      ? raw
      : 'rejected'
    return { outcome }
  }
  if (raw !== null && typeof raw === 'object') {
    const item = raw as { outcome?: unknown; allowedIds?: unknown; reason?: unknown }
    const outcome: VisibilityApprovalOutcome = item.outcome === 'allowed-once' || item.outcome === 'rejected' || item.outcome === 'timeout'
      ? item.outcome
      : 'rejected'
    const ids = Array.isArray(item.allowedIds)
      ? [...new Set(item.allowedIds.map(String).filter((id) => id !== ''))]
      : undefined
    // 0.50.0：拒绝原因只挂在 rejected 上，且只在用户真的填了时才带。
    const reason = outcome === 'rejected' ? normalizedApprovalReason(item.reason) : undefined
    return {
      outcome,
      ...(ids !== undefined ? { allowedIds: ids } : {}),
      ...(reason !== undefined ? { reason } : {}),
    }
  }
  return { outcome: 'rejected' }
}

/** 屏蔽的目标：一个作用域，或一条记录（完整 id / 前缀）。 */
export interface MemoryBlockTarget {
  scope?: string
  /** 记录 id 或前缀（8 位短 id 也可）。 */
  id?: string
}

/** Agent 发起的一次屏蔽请求（0.32.0）。 */
export interface MemoryBlockRequest extends MemoryBlockTarget {
  /** `session` = 只影响本会话（含子 Agent）；`workspace` = 影响该工作区所有会话。 */
  level?: BlockLevel
  reason?: string
  description?: string
  tool?: string
  signal?: AbortSignal
}

/** 屏蔽结果。`outcome='blocked'` 表示这些目标现在确实处于屏蔽状态。 */
export interface MemoryBlockResult {
  outcome: 'blocked' | 'rejected' | 'timeout' | 'unavailable'
  blocks: MemoryBlock[]
  /** 解析到的记录（按 id / 前缀屏蔽时给出，便于工具回报）。 */
  records: Array<{ id: string; scope: string; kind: string }>
  /** 需要审批时给出的审批 id。 */
  approvalId?: string
  /** 目标里有没有规则（规则一律要审批）。 */
  containsRule?: boolean
  /** 0.50.0：用户拒绝时填写的原因（可选）。 */
  reason?: string
}

/** 一条屏蔽的对外视图（面板 / 工具）。 */
export interface MemoryBlockView {
  id: string
  level: BlockLevel
  scope?: string
  recordId?: string
  prefix?: string
  recordKind?: string
  createdAt: number
  createdBy: string
  reason?: string
}

interface PendingVisibilityApproval extends VisibilityApprovalView {
  resolve(answer: VisibilityApprovalAnswer): void
  timer: ReturnType<typeof setTimeout> | undefined
}

/** 普通限制下一次审批最多等多久;超时按拒绝处理(工具不会无限挂住)。 */
const VISIBILITY_APPROVAL_TTL_MS = 5 * 60_000

/** 审批浮层一次最多展示多少条范围外命中(工具侧仍会返回全部允许的命中)。 */
const VISIBILITY_APPROVAL_MAX_ITEMS = 20

/**
 * 归档对账的节流窗口（0.32.0）。宿主工作区清单每次目录/统计查询前对一次账，
 * 5 秒窗口足够覆盖连续的面板轮询，又不会把 `workspaceRegistry.list()` 读成热路径。
 */
const ARCHIVE_RECONCILE_INTERVAL_MS = 5_000

/**
 * 没有显式覆盖时的默认限制等级(0.20.0 起)。
 * 默认范围 = 当前会话 + 当前项目 + global;范围外命中走一次审批。
 */
export const DEFAULT_VISIBILITY_LEVEL: VisibilityLevel = 'normal'

export class LocalMemoryService implements MemoryServiceApi {
  readonly cfg: ResolvedConfig
  readonly store: MemoryStore
  readonly embed: EmbedClient
  private rerankBudget: DailyBudget
  private rerankCache = new RerankCache()
  /** Host-provided one-shot LLM call; null = rerank disabled (recall order). */
  private llmInvoke: LlmInvoke | null = null
  /** 写路径的默认口径(tools.defaultScope);'session' 拿不到会话时回退 project。 */
  private defaultWriteScope: 'session' | 'project' | 'global' = 'session'
  /** 注册表和会话路径都不可用时的项目键。 */
  private projectScope: MemoryScope | undefined
  /** 上次发现磁盘 scope 的时间(限流用;0 = 还没发现过)。 */
  private discoveredAt = 0
  /** "同一目录不同写法"的项目作用域是否已经合并过(每个进程只做一次)。 */
  private scopesReconciled = false
  /** 作用域别名(project:<路径> → 显示名),落盘 <storeDir>/scopes.json。 */
  private names: ScopeNames
  /** 作用域用途等元数据；每作用域一个文件，旧作用域按需懒合成。 */
  private readonly meta: ScopeMetaStore
  /** 注入设置(面板「设置」标签页可改;落盘在 <storeDir>/settings.json)。 */
  private inject: InjectSettings
  /** 会话级「记忆可见范围」覆盖;没有覆盖时沿用默认集合。 */
  private readonly visibility: SessionVisibilityStore
  /** 工作区级「绑定作用域」:默认范围会额外并入这些作用域。 */
  private readonly bindings: WorkspaceBindingsStore
  /** 会话级授权（Agent 申请、用户批准）；独立于 visibility 策略。 */
  private readonly grants: SessionGrantsStore
  /**
   * 子代理从父链可继承的授权上限（0.48.0）。没有文件 = 旧语义（全部继承）；
   * 有文件则按 cap 收窄继承，子会话自己的 grant 不受限。
   */
  private readonly delegationCaps: DelegationCapStore
  /** 屏蔽（0.32.0）：Agent 主动藏起无关记忆；会话级 + 工作区级两层。 */
  private readonly blocks: MemoryBlocksStore
  /** 项目作用域归档（0.32.0）：绑定工作区，工作区删除/重加自动归档/恢复。 */
  private readonly archive: ScopeArchiveStore
  /** 权限申请 / 授权生命周期审计（approvals.jsonl，不含正文）。 */
  private readonly approvalAudit: ApprovalAuditStore
  /** 记忆钩子（0.35.0）：规则记忆附带的可执行校验/解析脚本，独立于记忆存储。 */
  private readonly hooks: HookStore
  /**
   * 钩子逐次调用审计环（0.40.0）：只存内存、进程重启即清空。
   *
   * 累计计数回答不了「刚才那次是谁触发的、为什么没改写」；这里保留最近
   * `HOOK_CALL_LOG_MAX` 次真实运行（试跑不算），供 memory_hooks 的 audit 视图读。
   */
  private readonly hookCalls: HookCallRecord[] = []
  /** 钩子运行设置（随 settings.json 的 hooks 小节落盘）。 */
  private hookCfg: HookSettings
  /** 可见域变更通知:下一次 pre-step 注入给 Agent 后删除(按会话)。 */
  private readonly visibilityNotices = new Map<string, { config: SessionVisibilityConfig | null; at: number }>()
  /** 权限变更通知(0.25.0):授予 / 撤销；下一次 pre-step 注入给 Agent 后删除。 */
  private readonly permissionNotices = new Map<string, { at: number; changes: PermissionNoticeChange[] }>()
  /** 普通限制下等待用户审批的范围外访问(按审批 id)。 */
  private readonly pendingApprovals = new Map<string, PendingVisibilityApproval>()
  private approvalSeq = 0
  /** 最近一次钩子审批被拒时用户填写的原因（0.50.0，只在内存里暂存给工具回报）。 */
  private lastHookRejectReason: string | undefined
  /**
   * 会话 id → live session 的只读查询(用于沿 parentSession 链继承可见范围)。
   * 宿主侧 apply.ts 注入;旧宿主 / 测试里没有时退化为只看当前会话。
   */
  private sessionLookup: ((id: string) => unknown) | undefined
  private workspaceRegistry?: () => WorkspaceRegistry | undefined
  /**
   * 宿主归档会话查询（0.30.0）：`workspaceRegistry.archivedSessionIds` 的惰性读取。
   * 宿主侧 apply.ts 注入；没有时按「没有归档」处理（纯本地 / 测试环境）。
   */
  private archivedLookup: (() => readonly string[] | undefined) | undefined
  /**
   * 宿主工作区存在性查询：按需同步读取工作区及环境清单。
   * 返回 undefined = 宿主服务不可用，此时不改动归档状态。
   */
  private workspaceExists: ((scope: string) => boolean | undefined) | undefined
  /** 上一次归档对账的时间（节流用）。 */
  private archiveReconciledAt = 0
  /** 注入半边的审计收集器(可选;没有注入半边时保持 null)。 */
  private injectAuditSink: {
    list?(sessionId?: string): unknown
    query?(query?: unknown): unknown
    stats?(): unknown
    clear?(scope: { sessionId?: string; before?: number }): unknown
    dispose?(): void
  } | null = null

  constructor(config: MemoryLocalConfig = {}) {
    this.cfg = resolveConfig(config)
    this.inject = this.loadInjectSettings((config as { inject?: unknown }).inject, (config as { hooks?: unknown }).hooks)
    this.names = new ScopeNames(join(this.cfg.storeDir, 'scopes.json'), {
      // 别名不能占用一个真实存在的作用域键：自定义作用域的名字本身就是键，
      // 被别名抢走后所有对该名字的引用都会落到别名目标上（0.55.0 的劫持 bug）。
      existingScopeKey: (name) => this.realScopeKeyFor(name),
    })
    this.meta = new ScopeMetaStore({ root: this.cfg.storeDir })
    this.visibility = new SessionVisibilityStore({ root: this.cfg.storeDir })
    this.bindings = new WorkspaceBindingsStore({ root: this.cfg.storeDir })
    this.grants = new SessionGrantsStore({ root: this.cfg.storeDir })
    this.delegationCaps = new DelegationCapStore({ root: this.cfg.storeDir })
    this.blocks = new MemoryBlocksStore({ root: this.cfg.storeDir })
    this.archive = new ScopeArchiveStore({ root: this.cfg.storeDir })
    this.approvalAudit = new ApprovalAuditStore({ root: this.cfg.storeDir })
    this.hooks = new HookStore({
      root: this.cfg.storeDir,
      onWarn: (m) => console.warn(`[dsh-memory-local] ${m}`),
    })
    // 注意:loadInjectSettings() 已经把 settings.json 里的 hooks 小节覆盖进
    // hookCfg 了(带磁盘覆盖)。这里绝不能再用 config 重新赋值 —— 那会把磁盘
    // 上的覆盖冲掉,表现为"面板改了设置,重启后又变回来"。config 只在
    // loadInjectSettings 里作为底座使用。
    this.rerankBudget = new DailyBudget(this.cfg.llm.dailyBudgetTokens)
    this.store = new MemoryStore(this.cfg.storeDir, { onWarn: (m) => console.warn(`[dsh-memory-local] ${m}`) })
    // Identity BEFORE the eager load (issue #1): ScopeStore skips its sidecar
    // validation entirely while the identity is unset (`if (this.vecIdentity && …)`),
    // so loading first would accept vectors from a previous embedding model
    // whenever the dimensions matched — and the next flush would then rewrite the
    // header as the new model, making the mismatch permanent.
    // pooling 也进身份(issue #3):同一个模型换 --pooling 等于换了一个向量空间
    // (last 与 cls 的余弦只有 0.35),以前它不在 identity 里,校验会静默放行。
    this.store.setVecIdentity(this.cfg.vector.model, this.cfg.vector.dims, this.cfg.vector.pooling)
    // 会话 scope 是按会话动态生成的,**不能**在这里 eager 加载(加载谁?);只预载
    // project 与 global 这两个稳定作用域。其余按需 peek/loadDiscovered。
    // eager 只加载"已存在"的 scope(peek),不会为不存在的 scope 建空文件。
    // 项目键此刻还看不到会话(没传 agent),所以这里只能预载"没有显式配置时的兜底键"
    // (= project:<process.cwd()>);真正的项目键在每次调用时按会话归属解析。
    const eager: MemoryScope[] = []
    if (this.cfg.projectEnabled) eager.push(this.defaultProjectScope)
    if (this.cfg.globalEnabled) eager.push('global')
    for (const scope of eager) this.store.peek(scope)
    this.embed = new EmbedClient({
      endpoint: this.cfg.vector.endpoint,
      model: this.cfg.vector.model,
      dims: this.cfg.vector.dims,
      timeoutMs: this.cfg.vector.timeoutMs,
    })
    this.startMaintenance()
    this.startEmbedServer()
  }

  /** 设置文件:与记忆数据同目录,便于一起备份/清理。 */
  get settingsPath(): string {
    return join(this.cfg.storeDir, 'settings.json')
  }

  /** 读取注入设置(归一化后的快照)。 */
  injectSettings(): InjectSettings {
    return normalizeInjectSettings(this.inject, this.inject)
  }

  // ---------------------------------------------------------------- 记忆钩子（0.35.0）

  /** 当前钩子设置（配置 + settings.json 覆盖后的快照）。 */
  hookSettings(): HookSettings {
    return { ...this.hookCfg }
  }

  /** 面板 / 配置改钩子设置。落盘进 settings.json 的 hooks 小节。 */
  updateHookSettings(patch: unknown): HookSettings {
    this.hookCfg = resolveHookSettings({ ...this.hookCfg, ...(typeof patch === 'object' && patch !== null ? patch : {}) })
    try {
      mkdirSync(this.cfg.storeDir, { recursive: true })
      const current = existsSync(this.settingsPath)
        ? JSON.parse(readFileSync(this.settingsPath, 'utf8')) as Record<string, unknown>
        : {}
      current.hooks = this.hookCfg
      writeFileSync(this.settingsPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8')
    } catch (error) {
      console.warn(`[dsh-memory-local] 无法写入钩子设置 ${this.settingsPath}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return this.hookSettings()
  }

  /** 全部钩子（含代码；只有 memory_hooks 与面板读它）。 */
  listHooks(): HookRecord[] {
    return this.hooks.list()
  }

  getHook(id: string): HookRecord | undefined {
    return this.hooks.get(id)
  }

  /** 新建 / 更新钩子。代码改过则旧的审批作废（审批按代码指纹记账）。 */
  saveHook(input: HookSaveInput): HookRecord {
    return this.hooks.save(input, this.hookSettings())
  }

  deleteHook(id: string): boolean {
    return this.hooks.delete(id)
  }

  /** 记一次用户审批（把当前代码的指纹记为已批准）。 */
  approveHook(id: string): boolean {
    const hook = this.hooks.get(id)
    if (hook === undefined) return false
    return this.hooks.approve(id, hashHookCode(hook.code))
  }

  /** 撤销审批（0.38.0）：代码保留、变回待批准；未批准不会运行。 */
  revokeHookApproval(id: string): boolean {
    return this.hooks.revoke(id)
  }

  /** 这条钩子是否还需要用户批准（代码变过也算需要）。 */
  hookPendingApproval(id: string): boolean {
    const hook = this.hooks.get(id)
    return hook === undefined ? false : hookNeedsApproval(hook, this.hookSettings())
  }

  /**
   * 带代码的规则首次保存：**向用户审批一次**。
   *
   * 审批按代码指纹记账（`approvedHash`），所以：
   *   - 同一段代码只问一次；
   *   - 代码改一个字符就要重新批准（否则改两笔就能继续用旧授权）。
   *
   * `requireApproval=false`（用户显式关掉）时直接记批准，不弹窗。
   * 没有审批通道（老宿主 / 测试）时**保守拒绝**：代码会在这个进程里执行，
   * 拿不到用户点头就不该让它跑起来。
   */
  async requestHookApproval(
    agent: unknown,
    id: string,
    options: { description?: string; signal?: AbortSignal } = {},
  ): Promise<'approved' | 'rejected' | 'timeout' | 'unavailable' | 'not-needed'> {
    const hook = this.hooks.get(id)
    if (hook === undefined) return 'unavailable'
    const settings = this.hookSettings()
    if (!hookNeedsApproval(hook, settings)) return 'not-needed'
    if (!settings.requireApproval) {
      this.hooks.approve(id, hashHookCode(hook.code))
      return 'approved'
    }
    // 没有会话就没有审批浮层可挂:requestOutOfScope 会挂一个 5 分钟的等待,
    // 在测试 / 老宿主里白白耗掉 5 分钟。这里直接判不可用 —— 代码保持未批准、
    // 永远不会执行,既安全又不会卡住调用方。
    if (this.rawSessionIdOf(agent) === undefined) return 'unavailable'
    const preview = hook.code.length > 3000 ? `${hook.code.slice(0, 3000)}…` : hook.code
    const answer = await this.requestOutOfScope(agent, {
      tool: 'memory_hooks',
      action: 'write',
      query: hook.name,
      mode: 'hook',
      ...(options.description !== undefined ? { description: options.description } : {}),
      items: [{
        id: hook.id,
        scope: hook.scopes.length > 0 ? hook.scopes.join(',') : '*',
        kind: 'code',
        content: `${hook.phase}｜${hook.name}\n${preview}`,
        tags: ['hook', hook.phase],
        importance: 1,
        updatedAt: Date.now(),
        reason: 'hook',
      } as VisibilityApprovalItem],
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
    if (answer.outcome === 'allowed-once') {
      this.hooks.approve(id, hashHookCode(hook.code))
      return 'approved'
    }
    // 0.50.0：拒绝原因只影响回报文案，不改变钩子的未批准状态。
    if (answer.outcome === 'rejected' && answer.reason !== undefined) this.lastHookRejectReason = answer.reason
    return answer.outcome === 'timeout' ? 'timeout' : answer.outcome === 'unavailable' ? 'unavailable' : 'rejected'
  }

  /** 最近一次钩子审批被拒时用户填写的原因（0.50.0）。 */
  hookRejectReason(): string | undefined {
    return this.lastHookRejectReason
  }

  /** 真正跑一批钩子（工具 / 注入共用）。未批准的钩子不会执行。 */
  runHooks(phase: HookPhase, input: Parameters<typeof runHooks>[2]): HookOutcome[] {
    // 0.40.0：真实运行进审计环（试跑 runHookTrial 不进 —— 那不是真实运行）。
    return runHooks(this.hooks, phase, input, this.hookSettings(), { audit: this.hookCalls })
  }

  /**
   * 重置一条钩子的运行统计（0.40.0）。
   *
   * 只清计数与最近结局，代码 / 批准指纹 / id / 创建时间都不动 —— 调完不会让一条
   * 待批准的脚本意外生效，也不会让已批准的脚本重新要审批。
   * 返回被清掉的次数；钩子不存在时返回 `null`。
   */
  resetHookStats(id: string): { runCount: number; errorCount: number; rejectCount: number } | null {
    return this.hooks.resetStats(id)
  }

  /**
   * 钩子逐次调用审计（0.40.0）：最新在前。
   *
   * 这是**内存环**，不是账本：最多保留 `HOOK_CALL_LOG_MAX` 条，进程重启即清空。
   * 想按钩子过滤就传 hookId；想只看改写了没生效的就传 rewritten:true。
   */
  hookCallLog(query: { hookId?: string; tool?: string; rewritten?: boolean; limit?: number } = {}): HookCallRecord[] {
    const limit = Math.max(1, Math.min(HOOK_CALL_LOG_MAX, Number(query.limit) || 50))
    const filtered = this.hookCalls.filter((entry) =>
      (query.hookId === undefined || entry.hookId === query.hookId)
      && (query.tool === undefined || entry.tool === query.tool)
      && (query.rewritten === undefined || entry.rewritten === query.rewritten))
    // 最新在前：排查时先看刚才那次。
    return filtered.slice(-limit).reverse()
  }

  /**
   * 试跑指定的一条钩子（memory_hooks run / 面板试跑）。
   *
   * 与 runHooks 唯一的区别是**绕过审批门禁**：新写的脚本还没批准时必须能先看判断
   * 结果，否则技能里"先 run 试跑再上线"的流程根本走不通。试跑不产生副作用 ——
   * 不写记忆、不改数据，只是把脚本跑一遍拿返回值；统计也不记（试跑不是真实运行）。
   */
  runHookTrial(id: string, input: Parameters<typeof runHooks>[2]): HookOutcome[] {
    const hook = this.hooks.get(id)
    if (hook === undefined) return []
    const started = Date.now()
    const result = runHookCode(hook.code, hook.phase, input, this.hookSettings())
    const crashed = result.error !== undefined
    return [{
      hook: {
        id: hook.id,
        name: hook.name,
        phase: hook.phase,
        ...(hook.ruleId !== undefined ? { ruleId: hook.ruleId } : {}),
      },
      ok: crashed ? true : result.ok,
      durationMs: Date.now() - started,
      ...(result.message !== undefined ? { message: result.message } : {}),
      ...(result.content !== undefined ? { content: result.content } : {}),
      ...(result.drop === true ? { drop: true } : {}),
      ...(crashed ? { error: result.error } : {}),
      ...(result.logs.length > 0 ? { logs: result.logs.slice(0, 20) } : {}),
      ...(result.raw !== undefined ? { raw: result.raw } : {}),
    }]
  }

  /**
   * 注入前解析：把一批记录按 before-inject 钩子处理一遍。
   *
   * 返回**新数组**（不改调用方持有的记录对象），并带回每个被改写/丢弃的 id，
   * 让注入审计能对上账。脚本崩溃等于没跑过，记录原样保留。
   */
  parseForInject(records: readonly MemoryRecord[], sessionId?: string): {
    records: MemoryRecord[]
    changed: Array<{ id: string; hook: string; option: 'rewritten' | 'dropped' }>
    warnings: string[]
  } {
    const settings = this.hookSettings()
    if (!settings.enabled || records.length === 0) return { records: [...records], changed: [], warnings: [] }
    const settingsView = this.hookSettingsView()
    const out: MemoryRecord[] = []
    const changed: Array<{ id: string; hook: string; option: 'rewritten' | 'dropped' }> = []
    const warnings: string[] = []
    for (const record of records) {
      let current = record
      let dropped = false
      // 同一批钩子里后面的脚本看到前面改写后的正文 —— 与保存路径的顺序一致。
      for (const hook of this.hooks.forRun('before-inject', { scope: record.scope, kind: record.kind }, settings)) {
        const outcomes = this.runHooks('before-inject', {
          memory: {
            id: current.id,
            scope: current.scope,
            kind: current.kind,
            content: current.content,
            tags: Array.isArray(current.tags) ? current.tags.map(String) : [],
            importance: current.importance,
            ...(current.triggers !== undefined ? { triggers: current.triggers } : {}),
            createdAt: current.createdAt,
            updatedAt: current.updatedAt,
          },
          tool: 'inject',
          ...(sessionId !== undefined ? { sessionId } : {}),
          settings: settingsView,
        })
        const outcome = outcomes.find((item) => item.hook.id === hook.id)
        if (outcome === undefined) continue
        if (outcome.error !== undefined) {
          warnings.push(`钩子「${hook.name}」在注入前解析时失败（已忽略）：${outcome.error}`)
          continue
        }
        if (outcome.drop === true) {
          dropped = true
          changed.push({ id: record.id, hook: hook.name, option: 'dropped' })
          break
        }
        if (typeof outcome.content === 'string' && outcome.content.trim() !== '' && outcome.content !== current.content) {
          current = { ...current, content: outcome.content }
          changed.push({ id: record.id, hook: hook.name, option: 'rewritten' })
        }
      }
      if (!dropped) out.push(current)
    }
    return { records: out, changed, warnings }
  }

  /**
   * 工具结果解析（0.40.0）：把同一批 before-inject 钩子也跑在**工具返回值**上。
   *
   * 为什么复用 before-inject 而不是新开一个时机：用户批准的是「注入摘要只取概括句」
   * 这条规则的**行为**，不是"某个通道"。分成两个时机意味着同一份逻辑要批两次、
   * 两处可能不一致 —— 一个已批准的脚本同时管注入和工具结果才符合直觉。
   *
   * 与 `parseForInject` 的差别只有两点：
   *   1. 输入不是整条 `MemoryRecord`，而是「一段待改写的文本」（摘要或正文）；
   *   2. `ctx.tool` 传**真实工具名**（memory_search / memory_list / memory_get），
   *      `ctx.target` 说明这段文本是 summary 还是 content，脚本据此分支。
   *
   * 返回的 `texts` 与入参等长、同序；`null` = 该条被脚本 drop（调用方自行剔除）。
   * 崩溃 / 超时一律保留原文 —— 工具调用绝不因为钩子坏了而失败。
   */
  parseForToolResult(
    items: ReadonlyArray<{
      id: string
      scope: string
      kind: string
      text: string
      tags?: readonly string[]
      importance?: number
      createdAt?: number
      updatedAt?: number
    }>,
    options: { tool: string; target?: 'content' | 'summary'; sessionId?: string },
  ): {
    texts: Array<string | null>
    changed: Array<{ id: string; hook: string; option: 'rewritten' | 'dropped' }>
    warnings: string[]
  } {
    const settings = this.hookSettings()
    const unchanged = (): Array<string | null> => items.map((item) => item.text)
    if (!settings.enabled || items.length === 0) {
      return { texts: unchanged(), changed: [], warnings: [] }
    }
    const settingsView = this.hookSettingsView()
    const target = options.target ?? 'content'
    const texts: Array<string | null> = []
    const changed: Array<{ id: string; hook: string; option: 'rewritten' | 'dropped' }> = []
    const warnings: string[] = []
    for (const item of items) {
      let current: string | null = item.text
      // 与注入通道同序：后面的脚本看到前面改写后的文本。
      for (const hook of this.hooks.forRun('before-inject', { scope: item.scope, kind: item.kind }, settings)) {
        const outcomes = this.runHooks('before-inject', {
          memory: {
            id: item.id,
            scope: item.scope,
            kind: item.kind,
            content: current ?? '',
            tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
            ...(item.importance !== undefined ? { importance: item.importance } : {}),
            ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
            ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
          },
          tool: options.tool,
          target,
          ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
          settings: settingsView,
        })
        const outcome = outcomes.find((entry) => entry.hook.id === hook.id)
        if (outcome === undefined) continue
        if (outcome.error !== undefined) {
          warnings.push(`钩子「${hook.name}」在改写工具结果时失败（已忽略）：${outcome.error}`)
          continue
        }
        if (outcome.drop === true) {
          current = null
          changed.push({ id: item.id, hook: hook.name, option: 'dropped' })
          break
        }
        if (typeof outcome.content === 'string' && outcome.content.trim() !== '' && outcome.content !== current) {
          current = outcome.content
          changed.push({ id: item.id, hook: hook.name, option: 'rewritten' })
        }
      }
      texts.push(current)
    }
    return { texts, changed, warnings }
  }

  /** 钩子沙箱的只读设置快照（注入与工具结果通道共用同一份口径）。 */
  private hookSettingsView(): { digestChars: number; impressionChars: number; recallChars: number } {
    const injectCfg = this.injectSettings()
    return {
      digestChars: 160,
      impressionChars: injectCfg.impression.chars,
      recallChars: 300,
    }
  }

  /** 注入半边注册审计收集器。重复注册时后一个覆盖前一个(激活重载)。 */
  attachInjectAudit(sink: {
    list?(sessionId?: string): unknown
    query?(query?: unknown): unknown
    stats?(): unknown
    clear?(scope: { sessionId?: string; before?: number }): unknown
    dispose?(): void
  } | null): void {
    // 显式解绑:插件半边 dispose 时必须清掉，否则面板会继续读到已停止更新的旧 store。
    if (sink === null) {
      try { this.injectAuditSink?.dispose?.() } catch { /* 审计清理失败不影响 provider */ }
    } else if (this.injectAuditSink !== null && this.injectAuditSink !== sink) {
      // 多激活实例不应悄悄覆盖：保留诊断日志，查询边界仍以最后注册者为准。
      console.warn('[dsh-memory-local] audit sink replaced by another activation')
    }
    this.injectAuditSink = sink
  }

  /** 显式解绑:只有当前 sink 或未指定 sink 时才清理，避免旧实例卸载误清新实例。 */
  detachInjectAudit(sink?: unknown): void {
    if (sink !== undefined && this.injectAuditSink !== null && sink !== this.injectAuditSink) return
    try { this.injectAuditSink?.dispose?.() } catch { /* 审计清理失败不影响 provider */ }
    this.injectAuditSink = null
  }

  /** 兼容旧调用：返回审计条目数组（最新在前）；没有注入半边时为空。 */
  injectAudit(sessionId?: string): unknown {
    try { return this.injectAuditSink?.list?.(sessionId) ?? [] } catch { return [] }
  }

  /** v2 查询：优先用类型化 sink；旧 sink 只有 list 时降级包装成单页。 */
  injectAuditPage(query?: unknown): unknown {
    try {
      const sink = this.injectAuditSink
      if (sink?.query !== undefined) return sink.query(query)
      const q = (query && typeof query === 'object' ? query : {}) as { sessionId?: string }
      const entries = sink?.list?.(q.sessionId) ?? []
      return {
        entries,
        total: Array.isArray(entries) ? entries.length : 0,
        stats: this.injectAuditStats(),
      }
    } catch {
      return { entries: [], total: 0, stats: this.injectAuditStats() }
    }
  }

  /** 审计容量/丢弃/写入错误等健康状态。 */
  injectAuditStats(): unknown {
    try {
      return this.injectAuditSink?.stats?.() ?? {
        entries: 0, capacity: 0, perSessionCapacity: 0, dropped: 0,
        writeErrors: 0, persistence: 'memory',
      }
    } catch {
      return {
        entries: 0, capacity: 0, perSessionCapacity: 0, dropped: 0,
        writeErrors: 0, persistence: 'degraded',
      }
    }
  }

  /** 面板改设置:合并补丁 → 落盘 → 返回新值。写盘失败只告警,不影响运行中的设置。 */
  updateInjectSettings(patch: unknown): InjectSettings {
    this.inject = mergeInjectSettings(this.inject, patch)
    try {
      mkdirSync(this.cfg.storeDir, { recursive: true })
      writeFileSync(this.settingsPath, `${JSON.stringify(this.inject, null, 2)}\n`, 'utf8')
    } catch (error) {
      console.warn(`[dsh-memory-local] 无法写入注入设置 ${this.settingsPath}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return this.injectSettings()
  }

  /** 配置先给底,磁盘上的 settings.json 覆盖它;坏文件忽略而不是启动失败。 */
  private loadInjectSettings(fromConfig: unknown, hooksFromConfig?: unknown): InjectSettings {
    const base = normalizeInjectSettings(fromConfig)
    // 无条件先给一份底座(配置里的 hooks),随后 settings.json 的 hooks 小节覆盖它。
    // 不这样做的话:没有 settings.json 时 hookCfg 就是 undefined,而有 settings.json
    // 时又只在文件分支里赋值 —— 两条路径不一致,且构造函数里那次赋值会把磁盘覆盖冲掉。
    this.hookCfg = resolveHookSettings(hooksFromConfig)
    try {
      if (existsSync(this.settingsPath)) {
        const parsed = JSON.parse(readFileSync(this.settingsPath, 'utf8')) as unknown
        const digest = (parsed as { digest?: Record<string, unknown> } | null)?.digest
        // 0.9.5 及以前的默认 digest 预算是 400,且没有 hintBudget 字段。
        // 升级到 0.9.6 时把"旧默认值"迁到新默认 800;显式写过 hintBudget 的配置不动。
        const oldDigestDefault = digest !== undefined && digest !== null
          && typeof digest === 'object' && digest.hintBudget === undefined
          && Number(digest.tokenBudget) === 400
        // 钩子设置也走这里：配置是底，settings.json 里的 hooks 小节覆盖它。
        const hookOverride = (parsed as { hooks?: unknown } | null)?.hooks
        if (hookOverride !== undefined) this.hookCfg = resolveHookSettings({ ...this.hookCfg, ...(typeof hookOverride === 'object' && hookOverride !== null ? hookOverride : {}) })
        const merged = mergeInjectSettings(base, parsed)
        if (oldDigestDefault) merged.digest.tokenBudget = base.digest.tokenBudget
        // 0.60.0：0.45.0~0.59.x 会把内置默认提示词直接铺进 settings.json，升级后
        // 每个提示词框里都躺着一份"像是自己写的"默认文案。这里做**一次性**迁移：
        // 只在**逐字节等于内置默认**时折回空串（那种值不可能是用户改出来的），
        // 真正自定义过的原样保留。迁移过就落一个标记文件 —— 否则用户后来点
        // 「填入默认提示词」显式写进去的文案，会在下次启动时被当成"没写过"再抹掉。
        return this.migrateBuiltinPromptsOnce(merged)
      }
    } catch (error) {
      console.warn(`[dsh-memory-local] 忽略损坏的注入设置 ${this.settingsPath}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return dropBuiltinPrompts(base)
  }

  /**
   * 一次性迁移标记：`<storeDir>/.prompts-defaulted`。
   *
   * 0.60.0 起设置里的提示词默认是空串（= 用内置默认），但老 settings.json 里存的是
   * 默认文案本身。迁移只在第一次升级时跑一次：跑过就落标记，之后用户显式写入的
   * 内容（哪怕正好等于内置默认，那是「填入默认提示词」的结果）一律原样保留。
   * 标记写不出来时按"已迁移"处理并继续，绝不因为迁移失败而拖垮启动。
   */
  private migrateBuiltinPromptsOnce(settings: InjectSettings): InjectSettings {
    const marker = join(this.cfg.storeDir, '.prompts-defaulted')
    if (existsSync(marker)) return settings
    const migrated = dropBuiltinPrompts(settings)
    // 迁移结果要落回磁盘，否则下次启动读到的还是那批默认文案（标记却已经在了，
    // 于是再也不会被折回空串）—— 那才是真正的状态不一致。
    if (migrated !== settings) {
      try {
        mkdirSync(this.cfg.storeDir, { recursive: true })
        writeFileSync(this.settingsPath, `${JSON.stringify(migrated, null, 2)}\n`, 'utf8')
      } catch (error) {
        console.warn(`[dsh-memory-local] 无法写回迁移后的注入设置 ${this.settingsPath}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    try {
      mkdirSync(this.cfg.storeDir, { recursive: true })
      writeFileSync(marker, `${new Date().toISOString()}\n`, 'utf8')
    } catch { /* 标记写不出来：本次照常迁移，下次启动会再迁一次（幂等） */ }
    return migrated
  }

  /**
   * 被其他记录 supersedes 指向的记录 id(=已退役)。scope 缺省时扫描全部已加载 scope。
   * 只读、不发现、不创建;注入半边/规则段/自动召回共用这一份口径。
   */
  supersededIds(scopes?: MemoryScope[]): string[] {
    const ids = new Set<string>()
    const stores = scopes === undefined
      ? this.store.allScopes()
      : scopes.map((scope) => this.store.peek(scope)).filter((s): s is NonNullable<typeof s> => s !== undefined)
    for (const store of stores) {
      for (const record of store.records.values()) {
        // 0.41.0：string 与 string[] 都收集；对外仍返回去重后的 string[]。
        const value = supersedesOf(record)
        if (typeof value === 'string') {
          if (value.length > 0) ids.add(value)
        } else if (Array.isArray(value)) {
          for (const entry of value) if (typeof entry === 'string' && entry.length > 0) ids.add(entry)
        }
      }
    }
    return [...ids]
  }

  /**
   * 0.52.0：全作用域只读反查「旧记录 id → 修正它的新记录 id」。
   * supersedes 记在新记录上且跨作用域（0.36.0），旧记录自身看不到反向关系；
   * 这里给工具层/面板一个权威口径，让"被谁修正"在检索与详情里可见。
   * 只读、不发现、不创建；一条旧 id 被多条修正时保留最后扫到的（不稳定但够用）。
   */
  correctedByMap(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const store of this.store.allScopes()) {
      for (const record of store.records.values()) {
        const value = supersedesOf(record)
        if (typeof value === 'string' && value.length > 0) out[value] = record.id
        else if (Array.isArray(value)) {
          for (const entry of value) if (typeof entry === 'string' && entry.length > 0) out[entry] = record.id
        }
      }
    }
    return out
  }

  /**
   * 同步列记录(只读、不触发磁盘发现)。系统提示里的「硬性规则」段每步都要
   * 渲染,必须是同步的;这里直接读已加载 scope 的内存快照。
   *
   * 默认排除已被 supersede 的旧记录;需要历史/审计时显式 includeSuperseded。
   */
  listSync(input: { scopes?: MemoryScope[]; kind?: string; limit?: number; includeSuperseded?: boolean; includeExpired?: boolean; agent?: unknown; sessionId?: string } = {}): MemoryRecord[] {
    const wanted = (input.scopes ?? []).map((scope) => this.canonicalScope(scope))
    // 注入侧必须按可见域的类型白名单过滤;工具侧不传 agent(它需要范围外命中来发起审批)。
    const visibleFilter = input.agent !== undefined ? this.visibilityFilterFor(input.agent) : undefined
    // 0.32.0：被屏蔽的作用域 / 记录不参与枚举与注入（规则段、过程索引、标签召回同一条路径）。
    const blockedFilter = this.blockFilter({
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      scopes: wanted,
    })
    const seen = new Set<MemoryScope>()
    const stores: ScopeStore[] = []
    const archivedScopes = this.archivedScopeKeys()
    for (const scope of wanted) {
      if (seen.has(scope)) continue
      seen.add(scope)
      // 0.30.0：归档会话作用域在归档期间不参与枚举 / 注入。
      // 0.32.0：项目作用域归档后同理（工作区被删除时自动标 dormant，仍然不参与）。
      if (archivedScopes.has(scope)) continue
      const s = this.store.peek(scope)
      if (s) stores.push(s)
    }
    // 0.36.0：supersedes 支持跨作用域，所以退役标记也必须跨作用域收集 ——
    // 一条落在 global 的修正版要能让 project 里的旧记录退出检索/注入。
    // scope 参数只用于过滤"要枚举哪些记录",不再限制"从哪些 scope 收集修正关系"。
    const retired = input.includeSuperseded ? new Set<string>() : new Set(this.supersededIds())
    const now = Date.now()
    const out: MemoryRecord[] = []
    for (const s of stores) {
      for (const rec of s.records.values()) {
        if (retired.has(rec.id)) continue
        // 过期 state 默认不参与任何自动注入/规则渲染;memory_get(id) 与面板仍可取。
        if (!input.includeExpired && rec.expiredAt !== undefined && rec.expiredAt < now) continue
        if (input.kind !== undefined && rec.kind !== input.kind) continue
        if (visibleFilter !== undefined && !visibleFilter(rec.scope, rec.kind)) continue
        if (blockedFilter !== undefined && blockedFilter({ id: rec.id, scope: rec.scope })) continue
        out.push(rec)
      }
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt)
    return out.slice(0, input.limit ?? 100)
  }

  /** Own the embedding backend's lifetime: spawn on activation, stop on dispose. */  private startEmbedServer(): void {
    // Nothing configured and retrieval switched off → do not even build the
    // manager, so no probe, no spawn attempt, no misleading panel state.
    if (!this.cfg.vector.enabled || !this.cfg.vector.configured) return
    this.embedServer = new EmbedServerManager(this.cfg.vector.spawn)
    // fire-and-forget: activation must never block on a model load
    void this.ensureEmbedServer(60_000).catch(() => { /* lifecycle never breaks activation */ })
  }

  /**
   * Start (or adopt) the embedding backend and arm the exit safety net.
   * Shared by the activation path and the panel's manual start button.
   */
  private async ensureEmbedServer(waitMs?: number): Promise<EmbedServerState> {
    const mgr = this.embedServer
    if (!mgr) return 'disabled'
    const state = await mgr.ensureRunning()
    if (state !== 'spawned' && state !== 'adopted-managed') return state
    // hard-exit safety net: cordis disposal covers a clean quit; this covers
    // the host dying without disposing us (the child must not be orphaned)
    if (!this.exitHook) {
      this.exitHook = () => { this.embedServer?.stop() }
      process.once('exit', this.exitHook)
    }
    const ready = await mgr.waitUntilReady(waitMs)
    if (!ready) console.warn('[dsh-memory-local] embed server: 启动超时,检索继续走词法降级')
    return state
  }

  /** Manual start from the memory panel (same semantics as activation). */
  startEmbedServerManually(): Promise<EmbedServerState> {
    return this.ensureEmbedServer(25_000)
  }

  /**
   * Manual stop from the memory panel. An instance we do not own is left alone
   * (it was started outside the app), so the UI can explain the refusal.
   */
  stopEmbedServerManually(): { stopped: boolean; reason: 'STOPPED' | 'EXTERNAL_INSTANCE' | 'NOT_RUNNING' } {
    const mgr = this.embedServer
    if (!mgr) return { stopped: false, reason: 'NOT_RUNNING' }
    if (!mgr.isOwned) return { stopped: false, reason: 'EXTERNAL_INSTANCE' }
    return { stopped: mgr.stop(), reason: mgr.isOwned ? 'NOT_RUNNING' : 'STOPPED' }
  }

  /**
   * Lifecycle snapshot for the memory panel.
   *
   * `mode` is what the panel needs to decide whether a start/stop switch even
   * makes sense:
   *   - 'off'      nothing configured → no switch, show how to opt in
   *   - 'external' we only know an endpoint (cloud or a server the user runs)
   *                → no switch, we must not claim ownership of that process
   *   - 'managed'  spawn is configured → the switch toggles OUR child process
   * `enabled` is the retrieval switch from config; when it is false while a
   * backend IS configured the panel explains the config instead of showing a
   * switch that cannot turn retrieval on.
   */
  async embedServerStatus(): Promise<{
    enabled: boolean
    configured: boolean
    mode: 'off' | 'external' | 'managed'
    endpoint: string
    model: string
    /** 当前选择的模型(面板显示用):清单里的人类可读名字。 */
    modelLabel: string
    presetId: string
    variantId: string
    /** 落盘的模型文件名与维度 —— 换模型时这两个会一起变。 */
    modelFile: string
    dims: number
    pooling: PoolingKind
    flavor: RuntimeFlavor | 'auto'
    spawnConfigured: boolean
    owned: boolean
    pid: number | null
    baseUrl: string
    reachable: boolean
    pendingEmbeds: number
    install: InstallProgress & { installed: boolean; root: string }
    /** What an uninstall would free, and how much data a wipe would remove. */
    maintenance: { usageBytes: number; paths: string[]; storeDir: string; records: number }
  }> {
    const mgr = this.embedServer
    const cfg = this.cfg.vector
    const pendingEmbeds = this.pendingEmbedCount
    const mode = !cfg.configured ? 'off' : cfg.spawnConfigured ? 'managed' : 'external'
    const usage = this.vectorInstallUsage()
    const base = {
      enabled: cfg.enabled,
      configured: cfg.configured,
      mode,
      endpoint: cfg.endpoint,
      model: cfg.model,
      modelLabel: cfg.modelLabel,
      presetId: cfg.presetId,
      variantId: cfg.variantId,
      modelFile: cfg.installModel.file,
      dims: cfg.dims,
      pooling: cfg.pooling,
      flavor: cfg.flavor,
      spawnConfigured: cfg.spawnConfigured,
      pendingEmbeds,
      install: this.installSnapshot(),
      maintenance: {
        usageBytes: usage.bytes,
        paths: usage.paths,
        // NOTE: `cfg` is the VECTOR config here, not the whole config — reading
        // cfg.storeDir would silently yield undefined (and JSON drops it).
        storeDir: this.cfg.storeDir,
        records: this.store.allScopes().reduce((n, s) => n + s.records.size, 0),
      },
    } as const
    if (!mgr) return { ...base, owned: false, pid: null, baseUrl: '', reachable: false }
    const reachable = await mgr.healthCheck()
    return { ...base, ...mgr.info(), reachable, pendingEmbeds }
  }

  /** Installer state for the panel (idle when nothing was ever requested). */
  private installSnapshot(): InstallProgress & { installed: boolean; root: string } {
    const root = this.cfg.vector.installRoot
    const modelFile = this.cfg.vector.installModel.file
    const installed = detectInstalled(root, modelFile) !== null
    const progress = this.installer?.progress ?? {
      phase: 'idle' as const,
      message: '',
      receivedBytes: 0,
      totalBytes: null,
      error: null,
      paths: installed ? installPaths(root, modelFile) : null,
    }
    return { ...progress, installed, root }
  }

  /**
   * 面板的"模型与硬件"报告:清单 + 当前选择 + 硬件 + 推荐。
   *
   * 硬件探测会 spawn 外部命令(Windows 上还有 PowerShell),所以**只在面板问的时候**跑,
   * 并且结果缓存 10 分钟 —— 绝不在插件激活路径上。
   */
  async modelsReport(force = false): Promise<{
    catalog: Array<{
      id: string; label: string; note: string; dims: number; pooling: PoolingKind
      languages: string; contextTokens: number; sizeBytes: number; installed: boolean
      variants: Array<{ id: string; label: string; bytes: number; file: string; installed: boolean }>
    }>
    current: { presetId: string; variantId: string; modelLabel: string; file: string; dims: number; pooling: PoolingKind; flavor: RuntimeFlavor | 'auto'; model: string }
    hardware: HostHardware | null
    recommendation: ReturnType<typeof recommendModel> | null
    locale: string
    records: number
  }> {
    const root = this.cfg.vector.installRoot
    const catalog = EMBEDDING_MODELS.map((model) => ({
      id: model.id,
      label: model.label,
      note: model.note,
      dims: model.dims,
      pooling: model.pooling,
      languages: model.languages,
      contextTokens: model.contextTokens,
      sizeBytes: variantBytes(model, this.cfg.vector.presetId === model.id ? this.cfg.vector.variantId : undefined),
      installed: model.variants.some((variant) => detectInstalled(root, variant.file) !== null),
      // 逐档判断"装没装":bge-m3 装了 Q4_K_M 不等于 Q8_0 也装了。
      // 判据与 detectInstalled 一致 —— 运行时 exe + 该档模型文件都在。
      variants: model.variants.map((variant) => ({
        id: variant.id, label: variant.label, bytes: variant.bytes, file: variant.file,
        installed: detectInstalled(root, variant.file) !== null,
      })),
    }))
    const records = this.store.allScopes().reduce((n, s) => n + s.records.size, 0)
    const locale = safeLocale()
    let hardware: HostHardware | null = null
    try {
      hardware = await this.hardwareSnapshot(force)
    } catch {
      hardware = null // 探测失败就只显示清单,不给推荐 —— 不猜
    }
    const recommendation = hardware === null
      ? null
      : recommendModel({ hardware, locale, recordCount: records, currentModelId: this.cfg.vector.presetId })
    return {
      catalog,
      current: {
        presetId: this.cfg.vector.presetId,
        variantId: this.cfg.vector.variantId,
        modelLabel: this.cfg.vector.modelLabel,
        file: this.cfg.vector.installModel.file,
        dims: this.cfg.vector.dims,
        pooling: this.cfg.vector.pooling,
        flavor: this.cfg.vector.flavor,
        model: this.cfg.vector.model,
      },
      hardware,
      recommendation,
      locale,
      records,
    }
  }

  /** 硬件探测结果缓存(默认 10 分钟),'auto' 风味与推荐共用它。 */
  private async hardwareSnapshot(force = false): Promise<HostHardware> {
    const now = Date.now()
    if (!force && this.hardwareCache !== null && now - this.hardwareAt < 600_000) return this.hardwareCache
    const hw = await probeHardware({ dir: this.cfg.vector.installRoot })
    this.hardwareCache = hw
    this.hardwareAt = now
    return hw
  }

  /** 把 'auto' 风味解析成具体风味(需要探测;失败则退回 CPU)。 */
  private async resolveFlavor(): Promise<RuntimeFlavor> {
    const configured = this.cfg.vector.flavor
    if (configured !== 'auto') return configured
    try {
      return pickFlavor(await this.hardwareSnapshot())
    } catch {
      return 'cpu'
    }
  }

  /** 面板选了模型/风味之后,把选择写进安装目录的 state 文件并更新运行中的配置。 */
  private applyModelSelection(override: ModelOverride): RuntimeFlavor | 'auto' {
    const synthetic: VectorConfigInput = override.custom !== undefined
      ? { customModel: override.custom }
      : { ...(override.preset !== undefined ? { preset: override.preset } : {}), ...(override.variant !== undefined ? { variant: override.variant } : {}) }
    const sel = resolveModelSelection(synthetic)
    const cfg = this.cfg.vector
    cfg.installModel = {
      file: sel.file,
      ...(sel.bytes !== undefined ? { bytes: sel.bytes } : {}),
      ...(sel.sources.length > 0 ? { sources: sel.sources } : {}),
    }
    cfg.presetId = sel.presetId
    cfg.variantId = sel.variantId
    cfg.modelLabel = sel.label
    cfg.pooling = sel.pooling
    cfg.dims = sel.dims
    cfg.model = sel.modelName
    cfg.spawn.pooling = sel.pooling
    if (override.flavor !== undefined) cfg.flavor = override.flavor
    cfg.spawn.gpuLayers = cfg.flavor === 'cpu' || cfg.flavor === 'auto' ? 0 : (cfg.spawn.gpuLayers || 99)
    writeModelState(cfg.installRoot, {
      presetId: sel.presetId === 'custom' ? undefined : sel.presetId,
      variantId: sel.variantId === 'custom' ? undefined : sel.variantId,
      ...(override.custom !== undefined ? { customModel: override.custom } : {}),
      ...(override.flavor !== undefined ? { flavor: override.flavor } : {}),
    })
    return cfg.flavor
  }

  /**
   * Panel action: download llama.cpp + the GGML model into installRoot, then
   * adopt them (start the managed server). Never runs on its own — a fresh
   * install downloads nothing until the user asks.
   *
   * `override` 是面板的选择(预设/档位/自定义 URL/风味):它会先落进安装目录的
   * state 文件(下次启动仍然生效),再按新选择下载。配置里写了 preset/customModel
   * 的话,配置永远优先 —— state 只是"面板选过什么"的记忆。
   */
  installVectorBackend(override: ModelOverride = {}): void {
    const flavor = this.applyModelSelection(override)
    const model = this.cfg.vector.installModel
    if (detectInstalled(this.cfg.vector.installRoot, model.file)) {
      this.adoptInstalledBackend()
      return
    }
    // 换模型时把上一个安装器的进度丢掉:它描述的是另一个文件。
    this.installer?.cancel()
    this.installer = new VectorInstaller({
      root: this.cfg.vector.installRoot,
      model: { file: model.file, ...(model.bytes !== undefined ? { bytes: model.bytes } : {}), ...(model.sources !== undefined ? { sources: model.sources } : {}) },
      ...(flavor === 'auto' ? {} : { flavor }),
      ...(this.cfg.vector.installModelSources && model.sources === undefined ? { modelSources: this.cfg.vector.installModelSources } : {}),
      // 关掉自动复用 gh 登录态时，显式传 '' 让安装器跳过读盘（'' 在安装器里
      // 就等于「强制匿名」，与 token: '' 的语义一致）。
      ...(this.cfg.vector.installUseGhCliToken ? {} : { ghCliToken: '' }),
      onProgress: (progress) => {
        if (progress.phase === 'done') this.adoptInstalledBackend()
      },
    })
    this.installer.start()
  }

  /** Panel action: abort an in-flight download. */
  cancelVectorInstall(): void {
    this.installer?.cancel()
  }

  /**
   * What the installer put on disk, so the panel can say "释放 xxx MB" before
   * offering to remove it. Counts only our own layout (runtime dir, models dir,
   * log + pid), never the memory store.
   */
  vectorInstallUsage(): { bytes: number; paths: string[] } {
    const paths = installPaths(this.cfg.vector.installRoot, this.cfg.vector.installModel.file)
    const roots = [paths.dir, join(this.cfg.vector.installRoot, 'models')]
    const files = [paths.logFile, `${paths.logFile}.pid`, `${paths.logFile}.err`]
    let bytes = 0
    const seen: string[] = []
    for (const p of [...roots, ...files]) {
      if (!existsSync(p)) continue
      seen.push(p)
      bytes += pathSize(p)
    }
    return { bytes, paths: seen }
  }

  /**
   * Remove the vector backend we installed (runtime + model + logs).
   *
   * Refuses when the configured backend lives outside installRoot: that is a
   * server the user installed and manages, and deleting it would be destroying
   * something we never created. The memory store is never touched — it lives
   * beside the runtime, not inside it.
   */
  uninstallVectorBackend(): {
    removed: boolean
    reason: 'REMOVED' | 'NOT_INSTALLED' | 'EXTERNAL_BACKEND'
    freedBytes: number
    paths: string[]
  } {
    const root = this.cfg.vector.installRoot
    const configuredExe = this.cfg.vector.spawn.exe
    if (configuredExe && !isInside(root, configuredExe)) {
      return { removed: false, reason: 'EXTERNAL_BACKEND', freedBytes: 0, paths: [] }
    }
    const usage = this.vectorInstallUsage()
    if (usage.paths.length === 0) {
      return { removed: false, reason: 'NOT_INSTALLED', freedBytes: 0, paths: [] }
    }
    // Stop our child first: on Windows the executable and its DLLs are locked
    // while it runs, so removal would fail with EBUSY/EPERM.
    try { this.embedServer?.stop() } catch { /* best effort */ }
    const removedPaths: string[] = []
    for (const p of usage.paths) {
      // Belt and braces: never step outside the install root, and never delete
      // the memory store even if someone pointed storeDir inside it.
      if (!isInside(root, p)) continue
      if (isInside(p, this.cfg.storeDir) || resolve(p) === resolve(this.cfg.storeDir)) continue
      try {
        rmSync(p, { recursive: true, force: true })
        removedPaths.push(p)
      } catch { /* leave it; the panel reports what went */ }
    }
    this.cfg.vector.configured = false
    this.cfg.vector.spawnConfigured = false
    this.cfg.vector.enabled = false
    this.embedServer = null
    return { removed: true, reason: 'REMOVED', freedBytes: usage.bytes, paths: removedPaths }
  }

  /**
   * Delete every memory record in every scope (the panel's "delete all data"
   * action, used when someone wants the plugin gone without leaving notes
   * behind). Goes through the store so the JSONL + vector sidecars stay
   * consistent instead of ripping files out from under a live store.
   */
  wipeAllRecords(): { removed: number; scopes: string[] } {
    let removed = 0
    const scopes: string[] = []
    for (const scope of this.store.allScopes()) {
      const ids = [...scope.records.keys()]
      if (ids.length === 0) continue
      let local = 0
      for (const id of ids) if (scope.remove(id)) local += 1
      removed += local
      scopes.push(scope.scope)
    }
    try { this.store.flush() } catch { /* scheduled flush covers it */ }
    return { removed, scopes }
  }

  /**
   * Switch the provider over to a backend that is now on disk: fill the spawn
   * config from the installed layout and start it. Idempotent.
   */
  private adoptInstalledBackend(): void {
    const paths = detectInstalled(this.cfg.vector.installRoot, this.cfg.vector.installModel.file)
    if (!paths) return
    this.cfg.vector.configured = true
    this.cfg.vector.spawnConfigured = true
    this.cfg.vector.enabled = true
    this.cfg.vector.spawn = {
      ...this.cfg.vector.spawn,
      enabled: true,
      exe: this.cfg.vector.spawn.exe ?? paths.exe,
      // 模型路径必须跟着**当前选择的模型**:换了模型就不能继续用上一个的文件(见 pickSpawnModel)。
      model: pickSpawnModel(this.cfg.vector.installModel.file, this.cfg.vector.spawn.model, paths.model),
      cwd: this.cfg.vector.spawn.cwd ?? paths.cwd,
      logFile: this.cfg.vector.spawn.logFile ?? paths.logFile,
      pooling: this.cfg.vector.pooling,
      gpuLayers: this.cfg.vector.flavor === 'cpu' || this.cfg.vector.flavor === 'auto' ? 0 : (this.cfg.vector.spawn.gpuLayers || 99),
      port: this.cfg.vector.spawn.port,
    }
    if (!this.embedServer) {
      this.startEmbedServer()
      return
    }
    void this.ensureEmbedServer(60_000).catch(() => { /* panel shows the outcome */ })
  }

  /**
   * 过期清理 + 容量淘汰（小时定时器与测试共用）。
   *
   * 0.30.0：归档会话作用域在归档期间**冻结** —— 过期与容量都不碰它们，
   * 恢复会话后记忆原样回来；恢复后下一次 housekeeping 再按原规则清理。
   */
  runHousekeeping(): { purged: string[]; evicted: string[] } {
    const frozen = (scope: string): boolean => this.isArchivedScope(scope)
    const purged = this.store.purgeExpired(Date.now(), frozen)
    const evicted = this.store.enforceLimit(this.cfg.maxRecordsPerScope, Date.now(), frozen)
    return { purged, evicted }
  }

  /**
   * Hourly expired-record purge + capacity eviction. M4 housekeeping; the
   * timer is unref'd so it never holds the process open, and cleared by
   * flushSync()/dispose.
   */
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null

  private startMaintenance(): void {
    this.maintenanceTimer = setInterval(() => {
      this.runHousekeeping()
      this.store.scheduleFlush(0)
    }, 3_600_000)
    this.maintenanceTimer.unref?.()
    // Pending-embed drain: the store queues ids whose embed failed (backend
    // down at save time, or vectors restored from a jsonl-only backup). Until
    // this timer existed nothing ever drained that queue — a single outage
    // stranded them forever (observable as 待嵌入>0 in the memory panel).
    this.embedRetryTimer = setInterval(() => {
      void this.retryPendingEmbeds().catch(() => {})
    }, 60_000)
    this.embedRetryTimer.unref?.()
    // First drain shortly after boot, when the backend is usually already up.
    const initial = setTimeout(() => {
      this.initialDrainTimer = null
      void this.retryPendingEmbeds().catch(() => {})
    }, 5_000)
    initial.unref?.()
    this.initialDrainTimer = initial
  }

  private embedRetryTimer: ReturnType<typeof setInterval> | null = null
  private initialDrainTimer: ReturnType<typeof setTimeout> | null = null
  /** Owns the llama-server child process when vector.spawn.enabled. */
  private embedServer: EmbedServerManager | null = null
  /** Lazily created by the panel's "download and configure" action. */
  private installer: VectorInstaller | null = null
  /** 硬件探测缓存(面板问了才探测,10 分钟内复用)。 */
  private hardwareCache: HostHardware | null = null
  private hardwareAt = 0
  private exitHook: (() => void) | null = null

  /**
   * Drain the pending-embed queue, probing through the circuit breaker first so
   * a backend that came back online is noticed (backfillEmbeddings itself
   * refuses to touch the network while marked unhealthy, and embed() is the
   * only path that can flip that flag back to healthy).
   */
  async retryPendingEmbeds(): Promise<number> {
    // Vector retrieval opt-in: with no configured backend there is nothing to
    // retry, and probing would only produce failed requests in the log.
    if (!this.cfg.vector.enabled || !this.cfg.vector.configured) return 0
    // Scopes load lazily, so without discovery the queue of an untouched scope
    // (e.g. a project store written by a previous session) is invisible here and
    // would never drain — exactly the 待嵌入>0 the panel showed on 2026-10-10.
    try { this.store.loadDiscovered() } catch { /* discovery is best-effort */ }
    if (this.pendingEmbedCount === 0) return 0
    if (!this.embed.isHealthy) {
      const probe = await this.embed.embed(['ping'], undefined, { timeoutMs: this.cfg.vector.writeTimeoutMs }).catch(() => null)
      if (!probe) return 0
    }
    return this.backfillAll({ throttleMs: 100 })
  }

  /**
   * 写路径默认 scope 口径(tools.defaultScope 取值)。
   * 兼容:旧调用方传的是**具体 scope 键**(如 'project:<cwd>'),此时按"固定项目"处理。
   */
  setDefaultScope(scope: 'session' | 'project' | 'global' | MemoryScope): void {
    if (scope === 'session' || scope === 'project' || scope === 'global') {
      this.defaultWriteScope = scope
      return
    }
    this.defaultWriteScope = 'project'
    this.projectScope = scope as MemoryScope
  }

  /** 固定项目 scope(只有**显式配置**才调);缺省由会话 cwd 决定。 */
  setProjectScope(scope: MemoryScope): void {
    this.projectScope = scope
  }

  /**
   * 拿不到会话时的项目键:显式配置优先,否则 `project:<process.cwd()>`
   * (用于构造期预载、以及任何没有 agent 上下文的兜底读写)。
   */
  private get defaultProjectScope(): MemoryScope {
    return (this.projectScope ?? `project:${process.cwd()}`) as MemoryScope
  }

  /**
   * Provide the one-shot LLM caller used by the rerank stage. Passing null
   * (or never calling) keeps retrieval on recall-order only. The cordis
   * wiring adapts `ctx.llm` into this; it is optional by design — the service
   * must never sit PENDING just because no LLM adapter is loaded.
   */
  setLlmInvoke(invoke: LlmInvoke | null): void {
    this.llmInvoke = invoke
  }

  /** 写路径默认口径('session' | 'project' | 'global')。 */
  get activeDefaultScope(): 'session' | 'project' | 'global' {
    return this.defaultWriteScope
  }

  /**
   * 当前项目键(诊断/测试用)。没有会话时就是兜底键 —— 真实调用请用 `scopeRefs(agent)`,
   * 那里的优先级是工作区 ID > 会话 cwd > 显式配置 > process.cwd()。
   */
  get activeProjectScope(): MemoryScope {
    return this.defaultProjectScope
  }

  private assertScopeAllowed(scope: MemoryScope): void {
    if (scope === 'global') {
      if (!this.cfg.globalEnabled) throw memoryError('SCOPE_DISABLED', 'global scope is disabled by configuration')
      return
    }
    if (scope.startsWith('project:')) {
      if (!this.cfg.projectEnabled) throw memoryError('SCOPE_DISABLED', 'project scope is disabled by configuration')
      return
    }
    if (scope.startsWith('session:')) {
      if (!this.cfg.sessionEnabled) throw memoryError('SCOPE_DISABLED', 'session scope is disabled by configuration')
      return
    }
    if (!this.cfg.customEnabled) throw memoryError('SCOPE_DISABLED', 'custom scopes are disabled by configuration')
  }

  /**
   * scopes.custom.max 只统计**新建**的自定义 scope,而且只统计自定义的
   * (会话 / project / global 既不计入也不受限)。
   *
   * 计数走 `store.customScopeCount()`,它会顺带扫一遍磁盘 —— 只在"内存里的已加载数已经触到
   * 上限"时才真扫,否则直接放行,避免每次保存都读一遍 projects/ 目录。
   */
  private assertCustomScopeBudget(scope: MemoryScope): void {
    if (!isCustomScope(scope)) return
    // 已有记录或已有元数据都算“已存在”：删光记录但保留元数据的作用域不该再占一个新名额。
    if (this.store.peek(scope) !== undefined || this.meta.has(scope)) return
    const loaded = this.store.allScopes().filter((s) => isCustomScope(s.scope)).length
    if (loaded < this.cfg.customMaxScopes && this.store.customScopeCount() < this.cfg.customMaxScopes) return
    throw memoryError(
      'SCOPE_LIMIT',
      `custom scope limit reached (${this.cfg.customMaxScopes}); reuse an existing scope instead. ${this.scopeInventory(5)}`,
    )
  }

  /** 作用域清单(名字 + 条数),给 SCOPE_LIMIT 之类的错误提示用。 */
  scopeInventory(limit = 20): string {
    const scopes = this.scopeStats()
    const lines = scopes.slice(0, limit).map((s) => `${s.scope}(${s.records})`)
    const rest = scopes.length - lines.length
    return rest > 0 ? `${lines.join(', ')}, …另有 ${rest} 个` : lines.join(', ')
  }

  /**
   * 写路径的 scope 解析:agent 上下文 → 当前会话 / 当前项目;模型省略 scope 时按
   * `tools.defaultScope`(默认 'session')落点。拿不到会话信息就回退 project,**不抛错**。
   */
  resolveWriteScope(agent: unknown, requested?: string): MemoryScope {
    const refs = this.scopeRefs(agent)
    const want = requested?.trim()
    if (want === undefined || want === '' || want.toLowerCase() === 'session') {
      // scopes.session 关掉时"当前会话"不存在:按 defaultScope 口径回退(默认口径是
      // session 而会话被关 → project),而不是让写撞上 SCOPE_DISABLED。
      const session = this.cfg.sessionEnabled ? refs.session : undefined
      return writeScopeForDefault(this.defaultWriteScope, { ...refs, session })
    }
    if (want.toLowerCase() === 'project') return refs.project
    if (want.toLowerCase() === 'global') return 'global'
    return requested as MemoryScope // 具体键(project:/session:/自定义名)由工具层 normalize 后传入
  }

  /** 按会话查实时归属，不能用环境里的任一目录推断权限。 */
  setWorkspaceRegistry(get: () => WorkspaceRegistry | undefined): void {
    this.workspaceRegistry = get
  }

  scopeRefs(agent: unknown): { session?: MemoryScope; project: MemoryScope } {
    const refs = resolveCurrentScopes(agent, { projectScope: this.projectScope })
    const id = this.rawSessionIdOf(agent)
    if (id && this.workspaceRegistry) {
      const header = (agent as { session?: { header?: { origin?: string; parentSession?: string } } }).session?.header
      const owner = workspaceOwner(this.workspaceRegistry(), id, header, this.sessionLookup)
      if (owner) refs.project = owner
    }
    return refs
  }

  /**
   * 当前项目 key(= `scopeRefs(agent).project`)。工具层用它解析 `scope:'project'`,保证与服务端
   * 读/写口径**同一处** —— 0.5.5 及以前工具层自己算了一份 `project:<process.cwd()>`,于是同一个
   * 概念在两个层各有各的答案。
   */
  projectKeyFor(agent: unknown): MemoryScope {
    return this.scopeRefs(agent).project
  }

  /** 宿主注入 live session 查询(用于沿 parentSession 链继承可见范围)。 */
  setSessionLookup(lookup: ((id: string) => unknown) | undefined): void {
    this.sessionLookup = lookup
  }

  /**
   * 宿主注入归档会话查询（0.30.0）。每次判定都实时读取，不缓存：
   * 归档/恢复是宿主 `workspaceRegistry` 的持久状态，读它才能保证
   * 「归档后检索不到、恢复后立刻能检索」与宿主的会话生命周期一致。
   * 服务未就绪 / 老宿主拿不到时按「没有归档」处理。
   */
  setArchivedSessionLookup(lookup: (() => readonly string[] | undefined) | undefined): void {
    this.archivedLookup = lookup
  }

  /** 宿主当前归档的会话 id 集合（实时读取；容错为空集合）。 */
  archivedSessionIds(): Set<string> {
    const out = new Set<string>()
    if (this.archivedLookup === undefined) return out
    try {
      const ids = this.archivedLookup()
      if (Array.isArray(ids)) {
        for (const id of ids) {
          if (typeof id === 'string' && id !== '') out.add(id)
        }
      }
    } catch {
      // 宿主服务未就绪：当作没有归档，绝不能因为生命周期查询失败而让检索挂掉。
    }
    return out
  }

  /** 已归档的**会话作用域键**集合（`session:<id>`）。 */
  private archivedSessionScopes(): Set<string> {
    const out = new Set<string>()
    for (const id of this.archivedSessionIds()) out.add(`session:${id}`)
    return out
  }

  /**
   * 所有**已归档作用域键**（0.32.0 起含项目作用域）。
   *
   * 会话作用域由宿主生命周期驱动（0.30.0），项目作用域由本服务持久化
   * （`archive/project.json`）。检索 / 枚举 / 统计统一问这一个集合，
   * 所以"归档后立刻搜不到、恢复后立刻回来"对两者都成立。
   */
  private archivedScopeKeys(): Set<string> {
    const out = this.archivedSessionScopes()
    // dormant 也算归档：工作区暂时被删掉，记忆仍然保留、仍然不参与检索。
    for (const entry of this.archive.list()) out.add(this.canonicalScope(entry.scope))
    return out
  }

  /** 这个作用域是否是已归档会话的作用域（只有 session: 键会命中）。 */
  isArchivedSessionScope(scope: string): boolean {
    if (typeof scope !== 'string' || !scope.startsWith('session:')) return false
    return this.archivedSessionIds().has(scope.slice('session:'.length))
  }

  /** 这个作用域是否已归档（会话作用域或项目作用域）。 */
  isArchivedScope(scope: string): boolean {
    if (typeof scope !== 'string' || scope === '') return false
    if (this.isArchivedSessionScope(scope)) return true
    const key = this.canonicalScope(scope)
    return this.archive.has(key)
  }

  /**
   * 归档一个项目作用域（0.32.0）。只有 `project:` 键可归档 —— global 与自定义
   * 作用域的生命周期不属于某个工作区，归档它们只会变成"悄悄藏起来"。
   */
  archiveScope(scope: string, by: string, note?: string): ScopeArchiveEntry {
    const key = this.canonicalScope(scope)
    if (!key.startsWith('project:')) {
      throw memoryError(
        'SCOPE_NOT_ARCHIVABLE',
        '只有会话作用域（随会话生命周期）与项目作用域（绑定工作区）可以归档；global 与自定义作用域不支持归档',
      )
    }
    const entry = this.archive.archive(key, by, note)
    if (entry === undefined) throw memoryError('SCOPE_NOT_ARCHIVABLE', `无法归档作用域 ${key}`)
    return entry
  }

  /** 解除项目作用域归档；返回是否真的解除了一条。 */
  restoreScope(scope: string): boolean {
    const key = this.canonicalScope(scope)
    return this.archive.restore(key)
  }

  /** 已归档的项目作用域清单（面板 / 目录用）。 */
  archivedProjectScopes(): ScopeArchiveEntry[] {
    return this.archive.list()
  }

  /**
   * 工作区存在性对账（0.32.0）：工作区从侧边栏删除时把归档标记为 dormant，
   * 重新加入时**自动解除归档**。`exists` 由宿主服务提供（`workspaceRegistry`），
   * 拿不到时保持现状。
   */
  reconcileArchivedScopes(exists: (scope: string) => boolean): string[] {
    return this.archive.reconcile(exists)
  }

  /**
   * 宿主工作区存在性查询（0.32.0）。返回 undefined = 宿主服务不可用
   * （这时**不能**改动任何归档状态）。
   */
  setWorkspaceExistsLookup(lookup: ((scope: string) => boolean | undefined) | undefined): void {
    this.workspaceExists = lookup
  }

  /**
   * 按宿主工作区清单对账归档状态（节流：同一个 5 秒窗口只跑一次）。
   *
   * 为什么不监听事件：宿主的 `workspace/delete` / `workspace/create` 是 UI 层
   * emit，不保证在服务层出现；而 `workspaceRegistry.list()` 是持久状态，读它
   * 才是唯一可靠的来源。
   *
   * @param force 跳过 5 秒节流（测试与用户手动「刷新」用）。
   * @returns 本次被自动解除归档的作用域（第一次调用时可能为空）。
   */
  reconcileArchivedScopesNow(force = false): string[] {
    const now = Date.now()
    if (!force && now - this.archiveReconciledAt < ARCHIVE_RECONCILE_INTERVAL_MS) return []
    this.archiveReconciledAt = now
    if (this.workspaceExists === undefined) return []
    return this.archive.reconcile(this.workspaceExists)
  }

  /**
   * 会话创建时**系统自动建立**会话作用域（0.30.0）。
   *
   * 只写 scope-meta（用途 + 创建者 system），不写任何记忆记录；用户 / Agent
   * 之后的第一条 `memory_save` 仍走原来的懒创建路径。已有元数据（用户改过用途、
   * 或之前保存过）时不覆盖。会话作用域类型被关闭时不动。
   *
   * @returns 是否新建了元数据。
   */
  ensureSessionScope(sessionId: string): boolean {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id === '' || !this.cfg.sessionEnabled) return false
    const scope = `session:${id}` as MemoryScope
    if (this.meta.get(scope) !== undefined) return false
    this.meta.put(scope, {
      description: '会话作用域：仅本会话可见的过程记忆；随会话归档与恢复（系统自动创建）。',
      createdBy: 'system',
      status: 'ready',
    })
    return true
  }

  /** 只保留当前配置允许的 scope(覆盖集合里若含被禁用的 scope,静默剔除)。 */
  private filterEnabledRules(rules: readonly VisibilityRule[]): VisibilityRule[] {
    const out: VisibilityRule[] = []
    // 已归档会话的作用域不在「可见域」里：用户归档前勾选过也一并剔除，
    // 恢复会话后规则会自动重新生效（规则本身没被改写）。
    const archived = this.archivedScopeKeys()
    for (const raw of rules) {
      const scope = this.canonicalScope(raw.scope)
      if (archived.has(scope)) continue
      if (out.some((rule) => rule.scope === scope)) continue
      switch (scopeKind(scope)) {
        case 'global': if (!this.cfg.globalEnabled) continue; break
        case 'project': if (!this.cfg.projectEnabled) continue; break
        case 'session': if (!this.cfg.sessionEnabled) continue; break
        default: if (!this.cfg.customEnabled) continue; break
      }
      // 0.19.1 起不再按记忆类型收窄:旧文件里的 kinds 忽略,只保留作用域;
      // 0.23.0 保留每个作用域的 read / write 状态(false 才落)。
      out.push({
        scope,
        ...(raw.read === false ? { read: false } : {}),
        ...(raw.write === false ? { write: false } : {}),
      })
    }
    return out
  }

  /**
   * 从会话 id 沿 parentSession 链找最近的显式可见域。
   *
   * 起点用**当前会话自己的 id**(不是 resolveCurrentScopes 映射后的父会话):
   * 子 Agent 自己也可以有一份覆盖;没有时才沿链继承父会话 / 根会话。
   * `inherited` = 找到的那份覆盖不属于当前会话自己。
   */
  private resolveVisibility(
    sessionId: string | undefined,
  ): { config: SessionVisibilityConfig; inherited: boolean } | undefined {
    const own = sessionId ?? ''
    let id = own
    const seen = new Set<string>()
    while (id !== '' && !seen.has(id)) {
      seen.add(id)
      const found = this.visibility.get(id)
      if (found !== undefined) return { config: found, inherited: id !== own }
      let parent: string | undefined
      try {
        const session = this.sessionLookup?.(id) as { header?: { parentSession?: unknown } } | undefined
        parent = typeof session?.header?.parentSession === 'string' && session.header.parentSession !== ''
          ? session.header.parentSession
          : undefined
      } catch { parent = undefined }
      id = parent ?? ''
    }
    return undefined
  }

  /** agent 上真实的会话 id(不映射到父会话);用于可见范围自己的文件。 */
  private rawSessionIdOf(agent: unknown): string | undefined {
    try {
      const session = (agent as { session?: { id?: unknown; header?: { id?: unknown } } } | undefined)?.session
      const id = session?.header?.id ?? session?.id
      return typeof id === 'string' && id !== '' ? id : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 沿 parentSession 链收集 grant（当前会话在前、父会话在后）。
   * 子 Agent 与父会话是同一个任务，应该继承父会话获批的权限。
   */
  /** 会话本身 + 沿 parentSession 链的祖先（当前会话在前）。 */
  private sessionChain(sessionId: string): string[] {
    const out: string[] = []
    const seen = new Set<string>()
    let id = sessionId
    while (id !== '' && !seen.has(id)) {
      seen.add(id)
      out.push(id)
      let parent: string | undefined
      try {
        const session = this.sessionLookup?.(id) as { header?: { parentSession?: unknown } } | undefined
        parent = typeof session?.header?.parentSession === 'string' && session.header.parentSession !== ''
          ? session.header.parentSession
          : undefined
      } catch { parent = undefined }
      id = parent ?? ''
    }
    return out
  }

  /**
   * 沿 parentSession 链收集 grant（0.48.0：按子会话的 delegation cap 收窄继承）。
   * 链首（会话自己）的 grant 永远属于自己，不受 cap 限制；祖先的 grant 只在 cap
   * 允许的 scope + permission 内继承。没有 cap 文件 = 旧语义（全部继承）。
   */
  private resolveGrantChain(sessionId: string): ScopeGrant[] {
    const out: ScopeGrant[] = []
    const chain = this.sessionChain(sessionId)
    const cap = this.delegationCaps.get(sessionId)
    chain.forEach((id, index) => {
      const grants = this.grants.list(id)
      for (const grant of grants) {
        if (index === 0 || cap === undefined) {
          // 会话自己的 grant 或没有上限：整条继承（旧语义）。
          out.push(grant)
          continue
        }
        // 祖先 grant：按 cap 逐权限收窄（一条 grant 可能同时含 read + write）。
        const scope = this.canonicalScope(grant.scope)
        const entry = cap.scopes.find((item) => this.canonicalScope(item.scope) === scope)
        if (entry === undefined) continue
        const allowed = grant.permissions.filter((permission) => entry.permissions.includes(permission))
        if (allowed.length === 0) continue
        out.push(allowed.length === grant.permissions.length ? grant : { ...grant, permissions: allowed })
      }
    })
    return out
  }

  /**
   * 当前 agent 的有效 grant：作用域仍启用、作用域代次一致（同名重建不复用旧授权）。
   * `grants.list()` 已过滤撤销 / 过期；这里再按 provider 的 canonicalScope 统一键。
   */
  private validGrants(agent: unknown): ScopeGrant[] {
    const sessionId = this.rawSessionIdOf(agent)
    if (sessionId === undefined) return []
    const out: ScopeGrant[] = []
    for (const grant of this.resolveGrantChain(sessionId)) {
      const scope = this.canonicalScope(grant.scope)
      if (!this.scopeEnabled(scope)) continue
      const meta = this.meta.get(scope)
      if (meta !== undefined && grant.scopeGeneration !== meta.generation) continue
      out.push({ ...grant, scope })
    }
    return out
  }

  /** 面板/诊断：当前会话（含父链）的有效授权快照。 */
  activeGrants(agent: unknown): ScopeGrant[] {
    return this.validGrants(agent)
  }

  /** 没有显式覆盖时的默认可见域范围(会话 + 项目 + global + 工作区绑定的作用域)。 */
  /** 默认三路(会话 + 项目 + global),**不含**工作区绑定;各自开关生效。 */
  private baseDefaultScopes(agent: unknown): MemoryScope[] {
    const refs = this.scopeRefs(agent)
    const out: MemoryScope[] = []
    const push = (scope: MemoryScope | undefined, enabled: boolean): void => {
      if (scope === undefined || !enabled || out.includes(scope)) return
      out.push(scope)
    }
    push(refs.session, this.cfg.sessionEnabled)
    push(refs.project, this.cfg.projectEnabled)
    push('global', this.cfg.globalEnabled)
    return out
  }

  /**
   * 面板:默认可见范围的**基础集合**(会话 + 项目 + global)。
   * 这些作用域天然包含在默认范围里,面板把它们显示为「已绑定」且不可取消;
   * 工作区绑定只用于**额外**并入的作用域。
   */
  defaultScopes(agent: unknown): MemoryScope[] {
    return this.baseDefaultScopes(agent)
  }

  /** 没有显式覆盖时的默认可见域范围(基础三路 + 工作区绑定的额外作用域)。 */
  private defaultReadScopes(agent: unknown): MemoryScope[] {
    const out = this.baseDefaultScopes(agent)
    const archived = this.archivedScopeKeys()
    const push = (scope: MemoryScope): void => {
      if (archived.has(scope)) return
      if (out.includes(scope)) return
      out.push(scope)
    }
    // 0.23.0:工作区绑定的作用域默认可见。会话作用域不能绑定,这里再守一次。
    const refs = this.scopeRefs(agent)
    for (const raw of this.bindings.get(refs.project)) {
      const scope = this.canonicalScope(raw)
      if (scopeKind(scope) === 'session') continue
      if (!this.scopeEnabled(scope)) continue
      push(scope)
    }
    return out
  }

  /** 某个具体作用域在当前配置下是否启用(global/project/session/custom 各自开关)。 */
  private scopeEnabled(scope: MemoryScope): boolean {
    switch (scopeKind(scope)) {
      case 'global': return this.cfg.globalEnabled
      case 'project': return this.cfg.projectEnabled
      case 'session': return this.cfg.sessionEnabled
      default: return this.cfg.customEnabled
    }
  }

  /**
   * 生效的「记忆可见域」。**永远有值**(0.20.0 起):没有显式覆盖时返回默认策略。
   * level='none' 时 scopes 仍保留(供面板/下次切换),但**不参与**读写限制。
   */
  visibilityPolicy(agent: unknown): VisibilityPolicyView {
    const resolved = this.resolveVisibility(this.rawSessionIdOf(agent))
    if (resolved === undefined) {
      return {
        level: DEFAULT_VISIBILITY_LEVEL,
        scopes: this.defaultReadScopes(agent).map((scope) => ({ scope })),
        source: 'default',
      }
    }
    return {
      level: resolved.config.level,
      scopes: this.filterEnabledRules(resolved.config.scopes),
      source: resolved.inherited ? 'inherited' : 'explicit',
    }
  }

  /**
   * **显式**「可见范围」的 scope 键列表(不含默认策略,注入半边用它判断是否被
   * 显式白名单收窄,并决定要不要把 inject.extraScopes 关掉)。
   * undefined = 本会话没有显式覆盖(或等级为 none);
   * [] = 显式设置了范围但全部被 scope 开关禁用,调用方必须按空处理。
   */
  visibleScopes(agent: unknown): MemoryScope[] | undefined {
    const resolved = this.resolveVisibility(this.rawSessionIdOf(agent))
    if (resolved === undefined || resolved.config.level === 'none') return undefined
    return this.filterEnabledRules(resolved.config.scopes)
      .filter((rule) => rule.read !== false)
      .map((rule) => this.canonicalScope(rule.scope))
  }

  /** 某个 scope 下允许的记忆类型;undefined = 不限制(可见且没有类型白名单)。 */
  visibleKinds(agent: unknown, scope: string): string[] | undefined {
    const policy = this.visibilityPolicy(agent)
    if (policy.level === 'none') return undefined
    const key = this.canonicalScope(scope)
    const rule = policy.scopes.find((item) => this.canonicalScope(item.scope) === key)
    if (rule === undefined) return []
    if (rule.read === false) return []
    return rule.kinds !== undefined && rule.kinds.length > 0 ? [...rule.kinds] : undefined
  }

  /**
   * 把 agent 解析成一次性授权上下文（可见域只解析一次）。
   * 纯函数 `authorize()` 是唯一规则出口；这里只负责把配置 / 策略翻译成上下文。
   */
  private accessContext(agent: unknown): AccessContext {
    const policy = this.visibilityPolicy(agent)
    return {
      level: policy.level,
      scopes: policy.scopes,
      enabled: {
        global: this.cfg.globalEnabled,
        project: this.cfg.projectEnabled,
        session: this.cfg.sessionEnabled,
        custom: this.cfg.customEnabled,
      },
      originOf: (scope) => scopeKind(scope),
      grants: this.validGrants(agent),
      archivedScopes: this.archivedScopeKeys(),
    }
  }

  /**
   * 统一授权判定：discover / read / write / delete 全部走这里。
   * 工具层、检索过滤、目录与注入都应以它为准，不再各自解释 absolute / normal / none。
   */
  authorize(agent: unknown, request: AccessRequest): AccessDecision {
    return authorizeAccess(
      { ...request, scope: this.canonicalScope(request.scope) },
      this.accessContext(agent),
    )
  }

  /**
   * 一次解析、多次判定的版本：检索会逐条判定命中，不能每条都重新解析可见域
   * （那会重复读会话文件、重复走 parentSession 链）。
   */
  accessEvaluator(agent: unknown): (request: AccessRequest) => AccessDecision {
    const context = this.accessContext(agent)
    return (request) => authorizeAccess(
      { ...request, scope: this.canonicalScope(request.scope) },
      context,
    )
  }

  /** 一条记录(scope + kind)是否可读。 */
  isRecordVisible(agent: unknown, scope: string, kind: string): boolean {
    return this.authorize(agent, { scope, action: 'read', kind }).allowed
  }

  /** 某个作用域是否可读(0.23.0:read 开关);等级 none 时恒为 true。 */
  isScopeReadable(agent: unknown, scope: string): boolean {
    return this.authorize(agent, { scope, action: 'read' }).allowed
  }

  /** 某个作用域是否可写(0.23.0:write 开关);等级 none 时恒为 true。 */
  isScopeWritable(agent: unknown, scope: string): boolean {
    return this.authorize(agent, { scope, action: 'write' }).allowed
  }

  /**
   * 一个作用域是否可写。0.20 的旧名保留给旧调用方;0.23 起 write 开关独立于 read,
   * 权威判断见 `isScopeWritable`。
   */
  isScopeOperable(agent: unknown, scope: string): boolean {
    return this.isScopeWritable(agent, scope)
  }

  /**
   * 批量过滤用的可见域判定(策略只解析一次,避免每条记录都走一遍 parentSession 链)。
   * undefined = 不限制。
   */
  private visibilityFilterFor(agent: unknown): ((scope: string, kind: string) => boolean) | undefined {
    if (this.visibilityPolicy(agent).level === 'none') return undefined
    const evaluate = this.accessEvaluator(agent)
    return (scope, kind) => evaluate({ scope, action: 'read', kind }).allowed
  }

  /** 面板:读取某会话自己的覆盖(null = 没有覆盖,继续用默认集合)。 */
  sessionVisibility(sessionId: string): SessionVisibilityConfig | null {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return null
    const config = this.visibility.get(sessionId.trim())
    return config === undefined ? null : config
  }

  /**
   * 面板:写入/清除某会话的覆盖。null = 恢复默认。
   * 也接受 0.18 的 `string[]`(按绝对限制 + 全部类型),避免外部调用方升级即断。
   */
  setSessionVisibility(sessionId: string, config: SessionVisibilityConfig | readonly string[] | null): SessionVisibilityConfig | null {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return null
    const normalized: SessionVisibilityConfig | null = config === null
      ? null
      : Array.isArray(config)
        ? { scopes: (config as readonly string[]).map((scope) => ({ scope })), level: 'absolute' as VisibilityLevel }
        : config as SessionVisibilityConfig
    const cleaned = normalized === null ? null : this.normalizeVisibilityConfig(normalized)
    const written = this.visibility.set(sessionId.trim(), cleaned)
    // 变更通知:下一次 pre-step 以 user 消息注入,让 Agent 知道新范围与新规则。
    this.visibilityNotices.set(sessionId.trim(), { config: written, at: Date.now() })
    return written
  }

  /** 绑定、屏蔽和记忆统一使用当前项目键。 */
  workspaceKeyFor(agent: unknown): MemoryScope {
    return this.scopeRefs(agent).project
  }

  /** 面板:当前工作区绑定的作用域(默认可见范围会额外并入它们)。 */
  workspaceBindings(agent: unknown): MemoryScope[] {
    const workspace = this.workspaceKeyFor(agent)
    return this.bindings.get(workspace).map((scope) => this.canonicalScope(scope))
  }

  /**
   * 面板:设置当前工作区绑定的作用域。
   *
   * 绑定只接受具体作用域键;会话作用域不能绑定(它属于某一次会话,不属于工作区)。
   * 空数组 = 取消全部绑定。
   *
   * 0.25.13:绑定**不**注入「记忆权限已更新」上下文提示。绑定是工作区级设置
   * (影响本工作区**新会话**的默认可见范围),当前会话自己读什么并没有变,给
   * Agent 塞一条权限通知只会误导它以为自己刚刚被重新授权 / 撤销。
   */
  setWorkspaceBindings(agent: unknown, scopes: readonly string[]): MemoryScope[] {
    const workspace = this.workspaceKeyFor(agent)
    const out: MemoryScope[] = []
    for (const raw of scopes) {
      const normalized = normalizeScopeInput(typeof raw === 'string' ? raw : '')
      if (!normalized.ok) throw memoryError(normalized.code, normalized.message)
      if (normalized.kind === 'all' || normalized.kind === 'current-session' || normalized.kind === 'current-project' || normalized.scope === undefined) {
        throw memoryError('SCOPE_INVALID', `绑定必须是具体作用域键: ${JSON.stringify(raw)}`)
      }
      const scope = this.canonicalScope(normalized.scope)
      if (scopeKind(scope) === 'session') {
        throw memoryError('SCOPE_INVALID', '会话作用域不能绑定到工作区(它只属于某一次会话)')
      }
      if (!this.scopeEnabled(scope)) throw memoryError('SCOPE_DISABLED', `作用域 ${scope} 已被禁用,不能绑定`)
      if (out.includes(scope)) continue
      out.push(scope)
    }
    const written = this.bindings.set(workspace, out)
    return written.map((scope) => this.canonicalScope(scope))
  }

  /** 校验并规范化面板提交的可见域(必须是具体作用域键;不接受 all/current-*)。 */
  private normalizeVisibilityConfig(config: SessionVisibilityConfig): SessionVisibilityConfig {
    const rules = cleanVisibilityRules(config.scopes)
    if (rules === undefined || rules.length === 0) {
      throw memoryError('SCOPE_EMPTY', '至少选择一个可见的记忆范围')
    }
    const out: VisibilityRule[] = []
    for (const rule of rules) {
      const normalized = normalizeScopeInput(rule.scope)
      if (!normalized.ok) throw memoryError(normalized.code, normalized.message)
      if (normalized.kind === 'all' || normalized.kind === 'current-session' || normalized.kind === 'current-project') {
        throw memoryError('SCOPE_INVALID', `可见范围必须是具体作用域键: ${JSON.stringify(rule.scope)}`)
      }
      if (normalized.scope === undefined) continue
      const scope = this.canonicalScope(normalized.scope)
      if (out.some((item) => item.scope === scope)) continue
      // 不再支持按记忆类型收窄:提交里的 kinds 一律忽略;read/write 只保留 false。
      out.push({
        scope,
        ...(rule.read === false ? { read: false } : {}),
        ...(rule.write === false ? { write: false } : {}),
      })
    }
    if (out.length === 0) throw memoryError('SCOPE_EMPTY', '至少选择一个可见的记忆范围')
    const level: VisibilityLevel = config.level === 'normal' || config.level === 'none' ? config.level : 'absolute'
    return { scopes: out, level }
  }

  /**
   * 取出并删除某会话待注入的「可见域变更」通知。
   * 沿 parentSession 链找:子 Agent 继承父会话的范围,也应该收到父会话的变更。
   */
  takeVisibilityNotice(agent: unknown): { config: SessionVisibilityConfig | null } | undefined {
    let id = this.rawSessionIdOf(agent) ?? ''
    const seen = new Set<string>()
    while (id !== '' && !seen.has(id)) {
      seen.add(id)
      const found = this.visibilityNotices.get(id)
      if (found !== undefined) {
        this.visibilityNotices.delete(id)
        return { config: found.config }
      }
      let parent: string | undefined
      try {
        const session = this.sessionLookup?.(id) as { header?: { parentSession?: unknown } } | undefined
        parent = typeof session?.header?.parentSession === 'string' && session.header.parentSession !== ''
          ? session.header.parentSession
          : undefined
      } catch { parent = undefined }
      id = parent ?? ''
    }
    return undefined
  }

  /** 每个 scope 下按类型统计条数(面板「类型」选择器用)。 */
  scopeKindStats(): Array<{ scope: MemoryScope; kind: string; records: number }> {
    const out: Array<{ scope: MemoryScope; kind: string; records: number }> = []
    for (const scope of this.store.allScopes()) {
      const counts = new Map<string, number>()
      for (const record of scope.records.values()) counts.set(record.kind, (counts.get(record.kind) ?? 0) + 1)
      for (const [kind, records] of [...counts].sort((a, b) => a[0].localeCompare(b[0]))) {
        out.push({ scope: scope.scope, kind, records })
      }
    }
    return out
  }

  /**
   * 普通限制:范围外命中时创建一条待审批,等待面板回答。
   * 超时返回 `'timeout'`(和用户主动拒绝区分开,工具层要把真实原因告诉模型);
   * 调用被中止按拒绝处理。
   */
  requestOutOfScope(
    agent: unknown,
    input: {
      tool: string
      /** 读 / 写 / 删;审批浮层按它换文案。缺省 read。 */
      action?: VisibilityAction
      query: string
      /** 模型为这次调用写的用途说明(0.22.0);弹窗展示给用户。 */
      description?: string
      /** 'grant' = 作用域权限申请；'block' = 屏蔽请求；缺省 = 记忆条目审批。 */
      mode?: ApprovalMode
      items: readonly VisibilityApprovalItem[]
      signal?: AbortSignal
    },
  ): Promise<VisibilityApprovalAnswer> {
    if (input.items.length === 0) return Promise.resolve({ outcome: 'allowed-once' })
    if (input.signal?.aborted) return Promise.resolve({ outcome: 'rejected' })
    const sessionId = this.rawSessionIdOf(agent) ?? ''
    const id = `vis-${Date.now().toString(36)}-${++this.approvalSeq}`
    const createdAt = Date.now()
    const expiresAt = createdAt + VISIBILITY_APPROVAL_TTL_MS
    const description = typeof input.description === 'string' ? input.description.replace(/\s+/g, ' ').trim().slice(0, 500) : ''
    const auditBase: ApprovalAuditEvent = {
      at: createdAt,
      event: 'requested',
      id,
      sessionId,
      tool: input.tool,
      action: input.action ?? 'read',
      mode: input.mode ?? 'records',
      scopes: [...new Set(input.items.map((item) => item.scope))],
      count: input.items.length,
      ...(description !== '' ? { description } : {}),
    }
    this.approvalAudit.append(auditBase)
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => finish({ outcome: 'rejected' }, 'aborted')
      const finish = (answer: VisibilityApprovalAnswer, why: 'timeout' | 'aborted'): void => {
        const pending = this.pendingApprovals.get(id)
        if (pending === undefined) return
        this.pendingApprovals.delete(id)
        if (timer !== undefined) clearTimeout(timer)
        try { input.signal?.removeEventListener('abort', onAbort) } catch { /* 已卸载 */ }
        this.approvalAudit.append({
          ...auditBase,
          at: Date.now(),
          event: why === 'timeout' ? 'timeout' : 'denied',
          outcome: answer.outcome,
        })
        pending.resolve(answer)
      }
      timer = setTimeout(() => finish({ outcome: 'timeout' }, 'timeout'), VISIBILITY_APPROVAL_TTL_MS)
      timer.unref?.()
      this.pendingApprovals.set(id, {
        id,
        sessionId,
        tool: input.tool,
        action: input.action ?? 'read',
        query: input.query,
        ...(description !== '' ? { description } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        items: input.items.slice(0, VISIBILITY_APPROVAL_MAX_ITEMS).map((item) => ({
          ...item,
          tags: [...item.tags],
        })),
        createdAt,
        expiresAt,
        resolve: resolve,
        timer,
      })
      try { input.signal?.addEventListener('abort', onAbort, { once: true }) } catch { /* 已中止 */ }
    })
  }

  /** 面板:当前所有待审批(可按会话过滤)。 */
  pendingVisibilityApprovals(sessionId?: string): VisibilityApprovalView[] {
    const out: VisibilityApprovalView[] = []
    for (const pending of this.pendingApprovals.values()) {
      if (sessionId !== undefined && sessionId !== '' && pending.sessionId !== sessionId) continue
      out.push({
        id: pending.id,
        sessionId: pending.sessionId,
        tool: pending.tool,
        action: pending.action,
        query: pending.query,
        ...(pending.description !== undefined ? { description: pending.description } : {}),
        ...(pending.mode !== undefined ? { mode: pending.mode } : {}),
        // 轮询载荷保持轻量:正文截到 1200 字,悬浮需要全文时面板再按 id 取一次。
        items: pending.items.map((item) => ({
          ...item,
          content: item.content.length > 1200 ? `${item.content.slice(0, 1200)}…` : item.content,
          tags: [...item.tags],
        })),
        createdAt: pending.createdAt,
        expiresAt: pending.expiresAt,
      })
    }
    return out.sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * 侧边栏阻塞提醒用的轻量快照(0.25.14)：只要审批身份 + 会话。
   *
   * 与 `pendingVisibilityApprovals` 同一份内存真值，但**不复制条目正文**：
   * 客户端全局轮询它来发布 `pendingInteraction`，让宿主侧边栏给等待审批的会话
   * 显示黄色圆点 /「待审批」；完整 payload 仍由 dock 按当前会话拉取。
   */
  pendingVisibilityApprovalPresence(sessionId?: string): VisibilityApprovalPresence[] {
    const out: VisibilityApprovalPresence[] = []
    for (const pending of this.pendingApprovals.values()) {
      if (sessionId !== undefined && sessionId !== '' && pending.sessionId !== sessionId) continue
      out.push({
        id: pending.id,
        sessionId: pending.sessionId,
        tool: pending.tool,
        action: pending.action,
        ...(pending.mode !== undefined ? { mode: pending.mode } : {}),
        createdAt: pending.createdAt,
        expiresAt: pending.expiresAt,
      })
    }
    return out.sort((a, b) => a.createdAt - b.createdAt)
  }

  /** 面板:回答一条待审批。返回 false = 已经不存在/已超时。 */
  answerVisibilityApproval(
    id: string,
    outcome: 'allowed-once' | 'rejected',
    allowedIds?: readonly string[],
    reason?: string,
  ): boolean {
    const pending = this.pendingApprovals.get(id)
    if (pending === undefined) return false
    this.pendingApprovals.delete(id)
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    // 0.50.0：用户在拒绝框里填的原因，只挂在最终真的按拒绝处理的答复上。
    const cleanReason = normalizedApprovalReason(reason)
    const rejectedReason = cleanReason !== undefined ? { reason: cleanReason } : {}
    let answer: VisibilityApprovalAnswer
    if (outcome !== 'allowed-once') {
      answer = { outcome, ...(outcome === 'rejected' ? rejectedReason : {}) }
    } else if (Array.isArray(allowedIds)) {
      const known = new Set(pending.items.map((item) => item.id))
      const picked = [...new Set(allowedIds.map(String).filter((itemId) => known.has(itemId)))]
      // 一条都没勾选 = 拒绝;全部勾选退化成老口径(不传 allowedIds = 全部允许)。
      answer = picked.length === 0
        ? { outcome: 'rejected', ...rejectedReason }
        : picked.length === known.size
          ? { outcome: 'allowed-once' }
          : { outcome: 'allowed-once', allowedIds: picked }
    } else {
      answer = { outcome: 'allowed-once' }
    }
    this.approvalAudit.append({
      at: Date.now(),
      event: answer.outcome === 'allowed-once' ? 'approved' : 'denied',
      id,
      sessionId: pending.sessionId,
      tool: pending.tool,
      action: pending.action,
      mode: pending.mode ?? 'records',
      scopes: [...new Set(pending.items.map((item) => item.scope))],
      count: pending.items.length,
      ...(answer.reason !== undefined ? { reason: answer.reason } : {}),
      outcome: answer.outcome,
    })
    pending.resolve(answer)
    return true
  }

  // ---------------------------------------------------------------- 屏蔽（0.32.0）

  /** 当前 agent 的会话链（自身 + 祖先），用于合并会话级屏蔽。 */
  private blockSessionIds(agent: unknown): string[] {
    const sessionId = this.rawSessionIdOf(agent)
    if (sessionId === undefined) return []
    return this.sessionChain(sessionId)
  }

  /** 当前 agent 的工作区键（= 项目作用域键）；拿不到会话时用兜底项目键。 */
  private blockWorkspaceKey(agent: unknown): string {
    return this.workspaceKeyFor(agent)
  }

  /**
   * 当前 agent 生效的**全部**屏蔽：会话级（含父链）+ 工作区级。
   *
   * 工作区级屏蔽对所有会话生效（含历史与将来），会话级只对当前会话链生效。
   * 结果按层级排：工作区级在前（它更"重"）。
   */
  blocksFor(agent: unknown): MemoryBlock[] {
    const out: MemoryBlock[] = []
    const seen = new Set<string>()
    const push = (block: MemoryBlock): void => {
      const key = block.scope !== undefined
        ? `${block.level}\0scope\0${block.scope}`
        : `${block.level}\0record\0${block.recordId ?? block.prefix ?? ''}`
      if (seen.has(key)) return
      seen.add(key)
      out.push(block)
    }
    const workspace = this.blockWorkspaceKey(agent)
    if (workspace !== '') {
      for (const block of this.blocks.list('workspace', workspace)) push(block)
    }
    for (const sessionId of this.blockSessionIds(agent)) {
      for (const block of this.blocks.list('session', sessionId)) push(block)
    }
    return out
  }

  /** 这个作用域当前是否被屏蔽（会话级或工作区级）。 */
  isScopeBlocked(agent: unknown, scope: string): boolean {
    const key = this.canonicalScope(scope)
    return this.blocksFor(agent).some((block) => block.scope === key)
  }

  /** 这条记录当前是否被屏蔽（作用域级屏蔽也算）。 */
  isRecordBlocked(agent: unknown, record: { id: string; scope: string }): boolean {
    const scope = this.canonicalScope(record.scope)
    return this.blocksFor(agent).some((block) => blockMatchesRecord(block, { id: record.id, scope }))
  }

  /**
   * 批量过滤用的屏蔽判定（undefined = 没有屏蔽，调用方跳过过滤）。
   *
   * 与 `visibilityFilterFor` 一样：一次解析、多次判定。调用方可以给 `agent`
   * （工具 / 面板），也可以只给 `sessionId` + `scopes`（注入链路拿不到 agent
   * 对象，但有会话 id 与本次召回的作用域集合，工作区级屏蔽由其中的 project:
   * 键确定）。
   */
  private blockFilter(input: { agent?: unknown; sessionId?: string; scopes?: readonly string[] }): ((record: { id: string; scope: string }) => boolean) | undefined {
    const blocks: MemoryBlock[] = []
    if (input.agent !== undefined) {
      blocks.push(...this.blocksFor(input.agent))
    } else {
      const sessionIds = typeof input.sessionId === 'string' && input.sessionId !== ''
        ? this.sessionChain(input.sessionId)
        : []
      for (const sessionId of sessionIds) blocks.push(...this.blocks.list('session', sessionId))
      const owner = input.sessionId && workspaceOwner(this.workspaceRegistry?.(), input.sessionId, undefined, this.sessionLookup)
      // 绑定的其他项目不拥有当前会话，不能用它们的屏蔽过滤本项目。
      for (const scope of owner ? [owner] : input.scopes ?? []) {
        const key = this.canonicalScope(scope)
        if (!key.startsWith('project:')) continue
        blocks.push(...this.blocks.list('workspace', key))
      }
    }
    if (blocks.length === 0) return undefined
    const scopeBlocked = new Set<string>()
    const recordIds = new Set<string>()
    const prefixes: string[] = []
    for (const block of blocks) {
      if (block.scope !== undefined) scopeBlocked.add(this.canonicalScope(block.scope))
      else if (block.recordId !== undefined) recordIds.add(block.recordId)
      else if (block.prefix !== undefined) prefixes.push(block.prefix)
    }
    return (record) => {
      if (scopeBlocked.has(this.canonicalScope(record.scope))) return true
      if (recordIds.has(record.id)) return true
      return prefixes.some((prefix) => record.id.startsWith(prefix))
    }
  }

  /** 面板 / 诊断：当前 agent 生效的屏蔽清单。 */
  listBlocks(agent: unknown): MemoryBlockView[] {
    return this.blocksFor(agent).map((block) => ({ ...block }))
  }

  /** 面板：某会话自己的会话级屏蔽（不含父链、不含工作区级）。 */
  sessionBlocks(sessionId: string): MemoryBlockView[] {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return []
    return this.blocks.list('session', sessionId.trim()).map((block) => ({ ...block }))
  }

  /** 面板：某工作区的工作区级屏蔽。 */
  workspaceBlocks(workspace: string): MemoryBlockView[] {
    if (typeof workspace !== 'string' || workspace.trim() === '') return []
    // 工作区键就是项目作用域键，必须走同一套规范化：`project:D:/x` 与
    // `project:D:\x` 是同一个工作区（Windows 上尤其容易踩），否则面板会查到空。
    const key = this.canonicalScope(workspace.trim())
    return this.blocks.list('workspace', key).map((block) => ({ ...block }))
  }

  /**
   * 解除一条屏蔽（面板 / 工具共用）。
   *
   * `level` 省略时先找会话级、再找工作区级 —— 用户点「解除」时不该被迫知道
   * 这条屏蔽当初是哪一层写下的。
   *
   * 面板可以显式给 `key`（会话 id 或 `project:<路径>`），这时不再从 agent 反推：
   * 面板是按「用户当前正在看的那一行」解除的，那个作用域不一定属于当前会话。
   */
  unblock(
    agent: unknown,
    match: { level?: BlockLevel; key?: string; id?: string; scope?: string; recordId?: string; prefix?: string },
  ): { level: BlockLevel; removed: number }[] {
    const out: Array<{ level: BlockLevel; removed: number }> = []
    const levels: BlockLevel[] = match.level !== undefined ? [match.level] : ['session', 'workspace']
    const explicit = typeof match.key === 'string' && match.key.trim() !== '' ? match.key.trim() : undefined
    for (const level of levels) {
      const keys = explicit !== undefined
        // 工作区级的 key 是项目作用域键，与 workspaceBlocks 一样要先规范化。
        ? [level === 'workspace' ? this.canonicalScope(explicit) : explicit]
        : level === 'session' ? this.blockSessionIds(agent) : [this.blockWorkspaceKey(agent)]
      for (const key of keys) {
        if (key === '') continue
        const before = this.blocks.list(level, key)
        if (before.length === 0) continue
        // match.scope 也要过同一套规范化：面板传的是 `project:D:/x`，落盘的是
        // `project:D:\x`，不折一次就永远匹配不上（表现为「点了解除没反应」）。
        const canonicalMatch = match.scope !== undefined
          ? { ...match, scope: this.canonicalScope(match.scope) }
          : match
        const after = this.blocks.remove(level, key, canonicalMatch)
        const removed = before.length - after.length
        if (removed > 0) out.push({ level, removed })
      }
    }
    return out
  }

  /** 清空某一层级的全部屏蔽。 */
  clearBlocks(agent: unknown, level: BlockLevel): number {
    const keys = level === 'session' ? this.blockSessionIds(agent) : [this.blockWorkspaceKey(agent)]
    let removed = 0
    for (const key of keys) {
      if (key === '') continue
      removed += this.blocks.list(level, key).length
      this.blocks.clear(level, key)
    }
    return removed
  }

  /**
   * Agent 请求屏蔽（0.32.0）。
   *
   * 审批矩阵（用户口径，不能改）：
   *   - 按**记录 id / 前缀**屏蔽 → 不弹审批（只是让这条记录不再打扰当前任务）；
   *   - 按**作用域**屏蔽 → 弹审批（会把整个域藏起来，影响面大）；
   *   - 目标是**规则**（kind='rule'）→ 一律弹审批，**即使按 id 屏蔽**；
   *   - **会话级** → 只影响本会话，不弹审批；
   *   - **工作区级** → 影响该工作区所有会话（含历史与将来），一律弹审批。
   */
  requestBlock(agent: unknown, input: MemoryBlockRequest): Promise<MemoryBlockResult> {
    return this.applyBlock(agent, input)
  }

  /** 仅供用户面板直接操作。不要改写共享服务上的审批方法，也不要把项目键伪装成 cwd。 */
  blockFromPanel(key: string, input: MemoryBlockRequest): Promise<MemoryBlockResult> {
    if (input.level === 'workspace') {
      const workspace = this.canonicalScope(key)
      if (!workspace.startsWith('project:')) throw memoryError('SCOPE_INVALID', '需要项目键')
      return this.applyBlock(undefined, input, workspace)
    }
    return this.applyBlock({ session: { id: key } }, input, key)
  }

  private async applyBlock(agent: unknown, input: MemoryBlockRequest, panelKey?: string): Promise<MemoryBlockResult> {
    const level: BlockLevel = input.level === 'workspace' ? 'workspace' : 'session'
    const sessionId = this.rawSessionIdOf(agent)
    const workspace = level === 'workspace' ? panelKey ?? this.blockWorkspaceKey(agent) : ''
    if (sessionId === undefined && level === 'session') {
      return { outcome: 'unavailable', blocks: [], records: [] }
    }
    if (workspace === '' && level === 'workspace') {
      return { outcome: 'unavailable', blocks: [], records: [] }
    }

    // 目标解析：scope 直接规范化；id / 前缀先解析出真实记录（屏蔽规则要知道 kind）。
    const scopeTarget = typeof input.scope === 'string' && input.scope.trim() !== ''
      ? this.canonicalScope(input.scope.trim())
      : undefined
    const idTarget = typeof input.id === 'string' && input.id.trim() !== '' ? input.id.trim() : undefined
    if (scopeTarget === undefined && idTarget === undefined) {
      return { outcome: 'unavailable', blocks: [], records: [] }
    }
    const records: Array<{ id: string; scope: string; kind: string }> = []
    if (idTarget !== undefined) {
      for (const record of this.getByIds([idTarget])) {
        records.push({ id: record.id, scope: record.scope, kind: record.kind })
      }
      if (records.length === 0) {
        // 解析不到也允许记一条前缀屏蔽：目标可能是被归档/暂时读不到的记录，
        // 记下来后等它出现时自动生效，比直接报错更贴近"别再打扰我"的意图。
        records.push({ id: idTarget, scope: scopeTarget ?? '', kind: '' })
      }
    }
    const containsRule = records.some((record) => record.kind === 'rule')
      || (scopeTarget !== undefined && this.scopeHasRule(scopeTarget))

    // 审批判定（用户口径，命中任一条就弹审批）：
    //   - 按**作用域**屏蔽 → 审批（整个域被藏起来，影响面大）；
    //   - **工作区级** → 审批（影响该工作区所有会话，含历史与将来）；
    //   - 目标是**规则**（kind='rule'）→ 审批，即使按 id、即使是会话级 ——
    //     重要规则不能被静默丢弃。
    // 只有「会话级 + 按记录 id / 前缀 + 不是规则」这一种不审批：影响面只有本会话的
    // 一条记录，模型自己就能撤销，弹卡只会打断工作流。
    const needsApproval = scopeTarget !== undefined || level === 'workspace' || containsRule
    if (needsApproval && panelKey === undefined) {
      const items: VisibilityApprovalItem[] = scopeTarget !== undefined
        ? [{
            id: scopeTarget,
            scope: scopeTarget,
            kind: 'scope',
            content: this.scopeBlockSummary(scopeTarget),
            tags: [],
            importance: 1,
            updatedAt: Date.now(),
            reason: 'scope',
          }]
        : records.map((record) => ({
            id: record.id,
            scope: record.scope,
            kind: record.kind,
            content: this.blockRecordSummary(record.id),
            tags: [],
            importance: 1,
            updatedAt: Date.now(),
            reason: 'scope' as const,
          }))
      const answer = normalizeApprovalAnswer(await this.requestOutOfScope(agent, {
        tool: input.tool ?? 'memory_block',
        action: 'write',
        query: scopeTarget ?? idTarget ?? '',
        ...(input.description !== undefined ? { description: input.description } : {}),
        mode: 'block',
        items,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      }))
      if (answer.outcome !== 'allowed-once') {
        return {
          outcome: answer.outcome === 'timeout' ? 'timeout' : 'rejected',
          ...(answer.reason !== undefined ? { reason: answer.reason } : {}),
          blocks: [], records, containsRule,
        }
      }
      // 用户可能只勾了其中几条：只写被允许的那些。
      const allowed = answer.allowedIds !== undefined ? new Set(answer.allowedIds) : undefined
      if (allowed !== undefined) {
        if (scopeTarget !== undefined && !allowed.has(scopeTarget)) {
          return { outcome: 'rejected', blocks: [], records, containsRule }
        }
        if (allowed.size === 0) return { outcome: 'rejected', blocks: [], records, containsRule }
      }
    }

    const now = Date.now()
    const createdBy = sessionId ?? 'panel'
    const written: MemoryBlock[] = []
    const write = (block: Omit<MemoryBlock, 'id' | 'createdAt' | 'createdBy' | 'level'>): void => {
      const full: MemoryBlock = {
        id: `blk-${now.toString(36)}-${written.length + 1}`,
        level,
        createdAt: now,
        createdBy,
        ...(input.reason !== undefined && input.reason.trim() !== '' ? { reason: input.reason.trim().slice(0, 500) } : {}),
        ...block,
      }
      const key = level === 'session' ? sessionId! : workspace
      const list = this.blocks.add(level, key, full)
      const stored = list.find((item) => item.scope === full.scope
        && item.recordId === full.recordId
        && item.prefix === full.prefix) ?? full
      written.push(stored)
    }
    if (scopeTarget !== undefined) write({ scope: scopeTarget })
    for (const record of records) {
      if (record.kind === '' && record.id === idTarget) {
        // 没解析到记录：只记前缀，等它出现时自动生效。
        write({ prefix: record.id })
        continue
      }
      // 记录级屏蔽写精确 id：解析到了就用 recordId，解析不到才退回 prefix
      //（前缀屏蔽会连带着命中同前缀的其它记录，精确 id 不会）。
      write({
        recordId: record.id,
        ...(record.kind !== '' ? { recordKind: record.kind } : {}),
      })
    }
    return { outcome: 'blocked', blocks: written, records, containsRule }
  }

  /** 某作用域里有没有规则（按作用域屏蔽时要提前告知用户"这会藏起规则"）。 */
  private scopeHasRule(scope: string): boolean {
    try {
      const store = this.store.peek(this.canonicalScope(scope))
      if (store === undefined) return false
      for (const record of store.records.values()) {
        if (record.kind === 'rule') return true
      }
    } catch { /* 读不到就当没有 */ }
    return false
  }

  /** 审批卡上「按作用域屏蔽」那一行的正文。 */
  private scopeBlockSummary(scope: string): string {
    const meta = this.meta.get(scope)
    const description = typeof meta?.description === 'string' && meta.description.trim() !== ''
      ? meta.description.trim()
      : defaultScopeDescription(scope)
    let count = 0
    let rules = 0
    try {
      const store = this.store.peek(this.canonicalScope(scope))
      if (store !== undefined) {
        for (const record of store.records.values()) {
          count += 1
          if (record.kind === 'rule') rules += 1
        }
      }
    } catch { /* 统计失败就不写条数 */ }
    const parts = [`作用域 ${scope}`]
    if (description !== '') parts.push(description)
    if (count > 0) parts.push(`共 ${count} 条记忆${rules > 0 ? `（含 ${rules} 条规则）` : ''}`)
    parts.push('屏蔽后本会话检索 / 注入 / 目录都不再包含它，随时可以解除。')
    return parts.join('｜')
  }

  /** 审批卡上「按记录屏蔽」那一行的正文。 */
  private blockRecordSummary(id: string): string {
    for (const record of this.getByIds([id])) {
      const content = record.content.length > 240 ? `${record.content.slice(0, 240)}…` : record.content
      return `${record.id.slice(0, 8)}｜${record.kind}｜${record.scope}｜${content}`
    }
    return `${id}（暂时读不到正文；屏蔽会在它出现后生效）`
  }

  /**
   * Agent 主动申请范围外作用域的会话权限（0.24.0 / D3）。
   *
   * 流程：先按统一授权判定逐条筛（已允许 / 已授权 / 不可申请都不弹卡），
   * 只把**可申请**的 scope + 权限合成审批卡（`mode='grant'`），用户批准后
   * 写入 `grants/<session>.json`（仅本会话，子 Agent 沿 parentSession 继承）。
   *
   * 一次性访问**不在**这里：它继续由 memory_* 的隐式审批处理；本工具只申请会话授权。
   */
  async requestScopeGrants(
    agent: unknown,
    input: {
      requests: ReadonlyArray<{ scope: string; permissions: readonly GrantPermission[] }>
      reason?: string
      description?: string
      signal?: AbortSignal
    },
  ): Promise<ScopeGrantRequestResult> {
    const sessionId = this.rawSessionIdOf(agent)
    const results: ScopeGrantRequestItemResult[] = []
    const describe = (request: { permissions: readonly GrantPermission[] }): GrantPermission[] =>
      [...new Set(request.permissions.filter((item): item is GrantPermission => item === 'read' || item === 'write'))]
    if (sessionId === undefined) {
      for (const request of input.requests) {
        const scope = this.canonicalScope(request.scope)
        for (const permission of describe(request)) results.push({ scope, permission, status: 'unavailable' })
      }
      return { results, outcome: 'unavailable', grants: [] }
    }

    const pending: Array<{ id: string; scope: MemoryScope; permission: GrantPermission }> = []
    const seen = new Set<string>()
    for (const request of input.requests) {
      const scope = this.canonicalScope(request.scope)
      for (const permission of describe(request)) {
        const key = `${scope}\0${permission}`
        if (seen.has(key)) continue
        seen.add(key)
        const decision = this.authorize(agent, { scope, action: permission === 'read' ? 'read' : 'write' })
        if (decision.allowed) {
          results.push({
            scope,
            permission,
            status: decision.source === 'grant' ? 'already-granted' : 'already-allowed',
          })
          continue
        }
        if (!decision.requestable) {
          results.push({ scope, permission, status: 'not-requestable', ...(decision.reason !== undefined ? { reason: decision.reason } : {}) })
          continue
        }
        pending.push({ id: `grant:${scope}:${permission}`, scope, permission })
      }
    }
    if (pending.length === 0) return { results, grants: [] }

    const reason = typeof input.reason === 'string' ? input.reason.replace(/\s+/g, ' ').trim().slice(0, 500) : ''
    const answer = await this.requestOutOfScope(agent, {
      tool: 'memory_scopes',
      action: 'read',
      query: reason === '' ? [...new Set(pending.map((item) => item.scope))].join(' ') : reason,
      ...(input.description !== undefined ? { description: input.description } : {}),
      mode: 'grant',
      items: pending.map((item) => ({
        id: item.id,
        scope: item.scope,
        kind: 'grant',
        content: item.permission === 'read' ? '只读访问' : '写入 / 删除',
        tags: [],
        importance: 0,
        updatedAt: Date.now(),
        reason: 'scope' as const,
        grantPermission: item.permission,
      })),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    })

    if (answer.outcome !== 'allowed-once') {
      const status: ScopeGrantRequestStatus = answer.outcome === 'timeout' ? 'timeout' : answer.outcome === 'unavailable' ? 'approval-unavailable' : 'denied'
      for (const item of pending) {
        results.push({ scope: item.scope, permission: item.permission, status })
      }
      return {
        results,
        outcome: answer.outcome,
        ...(answer.reason !== undefined ? { reason: answer.reason } : {}),
        grants: [],
      }
    }

    const approved = answer.allowedIds === undefined
      ? new Set(pending.map((item) => item.id))
      : new Set(answer.allowedIds)
    const granted: ScopeGrant[] = []
    for (const item of pending) {
      if (!approved.has(item.id)) {
        results.push({ scope: item.scope, permission: item.permission, status: 'denied' })
        continue
      }
      const meta = this.meta.get(item.scope)
      const grant = this.grants.add(sessionId, {
        scope: item.scope,
        permissions: [item.permission],
        grantedBy: 'user',
        ...(meta !== undefined ? { scopeGeneration: meta.generation } : {}),
      })
      granted.push(grant)
      this.recordPermissionNotice(sessionId, {
        event: 'granted',
        scope: item.scope,
        permissions: [item.permission],
        by: 'agent',
      })
      this.approvalAudit.append({
        at: Date.now(),
        event: 'granted',
        id: grant.id,
        sessionId,
        tool: 'memory_scopes',
        action: 'grant',
        mode: 'grant',
        scopes: [item.scope],
        permissions: [item.permission],
        outcome: 'granted',
      })
      results.push({ scope: item.scope, permission: item.permission, status: 'granted' })
    }
    return { results, outcome: 'allowed-once', grants: granted }
  }

  // ---------------------------------------------------------------- 子代理授权（0.48.0）

  /**
   * 当前会话的「有效权限全集」：可见域规则允许的 + 已授权 grant 的。
   * 收窄继承后，子代理能直接拿到的上限就是这份集合（父代理只能分出自己有的权限）。
   */
  effectiveScopePermissions(agent: unknown): EffectiveScopePermission[] {
    const policy = this.visibilityPolicy(agent)
    const out = new Map<string, EffectiveScopePermission>()
    const level = policy.level
    if (level === 'none') {
      // none = 不限制；把当前已知作用域都列成可读写，避免误判「父无权」。
      for (const scope of this.store.allScopes()) {
        out.set(scope.scope, { scope: scope.scope as MemoryScope, permissions: ['read', 'write'], source: 'policy' })
      }
    }
    for (const rule of policy.scopes) {
      const scope = this.canonicalScope(rule.scope)
      if (!this.scopeEnabled(scope)) continue
      const permissions = new Set<GrantPermission>(['read'])
      if (rule.write !== false) permissions.add('write')
      out.set(scope, { scope, permissions: [...permissions], source: 'policy' })
    }
    for (const grant of this.validGrants(agent)) {
      const scope = this.canonicalScope(grant.scope)
      const existing = out.get(scope)
      if (existing === undefined) {
        out.set(scope, { scope, permissions: [...grant.permissions], source: 'grant' })
      } else {
        for (const permission of grant.permissions) {
          if (!existing.permissions.includes(permission)) existing.permissions.push(permission)
        }
      }
    }
    return [...out.values()]
  }

  /**
   * 把子代理创建时的 memory_scopes 申请拆成「父已有权限」与「超出部分」。
   * 缺省申请 = 父会话当前有效权限全集（与旧的「全部继承」语义一致）。
   */
  planSubagentGrants(agent: unknown, requested?: readonly SubagentScopeRequest[]): SubagentGrantPlan {
    const parentPermissions = this.effectiveScopePermissions(agent)
    const byScope = new Map<string, Set<GrantPermission>>()
    for (const item of parentPermissions) byScope.set(item.scope, new Set(item.permissions))
    const wants = new Map<string, Set<GrantPermission>>()
    if (requested === undefined || requested.length === 0) {
      for (const item of parentPermissions) wants.set(item.scope, new Set(item.permissions))
    } else {
      for (const raw of requested) {
        const scope = this.canonicalScope(raw.scope)
        const permissions = new Set<GrantPermission>(
          raw.permissions.filter((permission): permission is GrantPermission => permission === 'read' || permission === 'write'),
        )
        if (permissions.size === 0) permissions.add('read')
        const prev = wants.get(scope) ?? new Set<GrantPermission>()
        for (const permission of permissions) prev.add(permission)
        wants.set(scope, prev)
      }
    }
    const within: ScopeCapEntry[] = []
    const beyond: ScopeCapEntry[] = []
    for (const [scope, permissions] of wants) {
      const allowed = byScope.get(scope) ?? new Set<GrantPermission>()
      const inside = [...permissions].filter((permission) => allowed.has(permission))
      const outside = [...permissions].filter((permission) => !allowed.has(permission))
      if (inside.length > 0) within.push({ scope, permissions: inside })
      if (outside.length > 0) beyond.push({ scope, permissions: outside })
    }
    return { parentPermissions, within, beyond }
  }

  /**
   * 把审批通过的子代理授权落盘：收窄子会话的继承上限、可选地在父会话保留新权限。
   * 子会话自己的 grant 也写入一份 —— 这样即使之后父会话撤销授权，子会话已拿到的
   * 权限仍然有效（父代理批准即放权给该子代理）。
   */
  commitSubagentGrants(
    parentAgent: unknown,
    childSessionId: string,
    grants: ReadonlyArray<{ scope: string; permissions: readonly GrantPermission[] }>,
    options: { retainInParent?: boolean; grantedBy?: string } = {},
  ): SubagentGrantCommitResult {
    const parentSessionId = this.rawSessionIdOf(parentAgent)
    const by = options.grantedBy ?? 'parent-agent'
    const normalized = grants.map((item) => ({ scope: this.canonicalScope(item.scope), permissions: item.permissions }))
    // 1) 收窄子会话的继承上限（只含本次提交的授权）。
    const cap = this.delegationCaps.set({ sessionId: childSessionId, scopes: normalized, grantedBy: by })
    // 2) 给子会话自己写 grant（own grant 不受 cap 限制）。
    const childGrants: ScopeGrant[] = []
    for (const item of normalized) {
      for (const permission of item.permissions) {
        const meta = this.meta.get(item.scope)
        childGrants.push(this.grants.add(childSessionId, {
          scope: item.scope,
          permissions: [permission],
          grantedBy: by,
          ...(meta !== undefined ? { scopeGeneration: meta.generation } : {}),
        }))
      }
    }
    // 3) 父会话保留新审批的权限范围（主代理保留新权限）。
    const parentGrants: ScopeGrant[] = []
    if (options.retainInParent === true && parentSessionId !== undefined) {
      for (const item of normalized) {
        for (const permission of item.permissions) {
          const meta = this.meta.get(item.scope)
          parentGrants.push(this.grants.add(parentSessionId, {
            scope: item.scope,
            permissions: [permission],
            grantedBy: 'user',
            ...(meta !== undefined ? { scopeGeneration: meta.generation } : {}),
          }))
          this.recordPermissionNotice(parentSessionId, {
            event: 'granted',
            scope: item.scope,
            permissions: [permission],
            by: 'agent',
          })
        }
      }
    }
    for (const item of normalized) {
      this.approvalAudit.append({
        at: Date.now(),
        event: 'granted',
        id: `subagent-${childSessionId}`,
        sessionId: childSessionId,
        tool: 'subagent',
        action: 'grant',
        mode: 'grant',
        scopes: [item.scope],
        permissions: [...item.permissions],
        outcome: 'granted',
      })
    }
    return { childGrants, parentGrants, cap }
  }

  /** 读取某会话的授权上限（面板 / 诊断）。 */
  delegationCap(sessionId: string): DelegationCap | undefined {
    return this.delegationCaps.get(sessionId)
  }

  /** 面板 / 诊断：当前会话的有效授权（含父会话继承）。 */
  grantList(agent: unknown): ScopeGrant[] {
    return this.validGrants(agent)
  }

  /**
   * 面板「记忆权限」：某会话当前有效授权（含父会话继承）。
   * grant.sessionId 标明授权来自哪个会话；与入参不同 = 继承自父会话，面板不可直接撤销。
   */
  sessionGrants(sessionId: string): ScopeGrant[] {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return []
    const agentLike = { session: { header: { id: sessionId.trim() } } }
    try {
      return this.validGrants(agentLike)
    } catch {
      return []
    }
  }

  /**
   * 取出并删除待注入的「权限变更」通知（0.25.0），同时附上当前有效授权快照。
   * 沿 parentSession 链找：子 Agent 继承父会话的授权，也应当收到父会话的授权变化。
   */
  takePermissionNotice(agent: unknown): PermissionNoticeView | undefined {
    let id = this.rawSessionIdOf(agent) ?? ''
    const seen = new Set<string>()
    while (id !== '' && !seen.has(id)) {
      seen.add(id)
      const found = this.permissionNotices.get(id)
      if (found !== undefined) {
        this.permissionNotices.delete(id)
        let grants: ScopeGrant[] = []
        try { grants = this.validGrants(agent) } catch { grants = [] }
        return { changes: [...found.changes], grants }
      }
      let parent: string | undefined
      try {
        const session = this.sessionLookup?.(id) as { header?: { parentSession?: unknown } } | undefined
        parent = typeof session?.header?.parentSession === 'string' && session.header.parentSession !== ''
          ? session.header.parentSession
          : undefined
      } catch { parent = undefined }
      id = parent ?? ''
    }
    return undefined
  }

  /** 记一条待注入的权限变更（同一会话合并，pre-step 一次性取走）。 */
  private recordPermissionNotice(sessionId: string, change: PermissionNoticeChange): void {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const existing = this.permissionNotices.get(sessionId)
    if (existing === undefined) {
      this.permissionNotices.set(sessionId, { at: Date.now(), changes: [change] })
      return
    }
    existing.changes.push(change)
    existing.at = Date.now()
  }

  /** 面板：撤销某会话的一条授权。已撤销 / 已过期的 id 返回 false（幂等语义下也算未找到）。 */
  revokeGrant(sessionId: string, id: string): boolean {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    // list() 已过滤撤销 / 过期：拿不到 before 说明这条授权已经不在生效集合里，
    // 不能再让 store.revoke() 对历史条目再写一次撤销（否则面板会 404 之外还误报成功）。
    const before = this.grants.list(sessionId).find((grant) => grant.id === id)
    if (before === undefined) return false
    const ok = this.grants.revoke(sessionId, id)
    if (ok) {
      this.approvalAudit.append({
        at: Date.now(),
        event: 'revoked',
        id,
        sessionId,
        tool: 'memory_scopes',
        action: 'revoke',
        mode: 'grant',
        scopes: [before.scope],
        permissions: before.permissions,
        outcome: 'revoked',
      })
      this.recordPermissionNotice(sessionId, {
        event: 'revoked',
        scope: before.scope,
        permissions: [...before.permissions],
        by: 'user',
      })
    }
    return ok
  }

  /** 面板 / 诊断：最近的审批与授权事件（不含记忆正文）。 */
  approvalAuditList(limit = 200): ApprovalAuditEvent[] {
    return this.approvalAudit.list(limit)
  }

  /**
   * 无显式 scope 时的**读取**合并集合:当前会话 + 当前项目 + global(各自开关生效、按 key 去重)。
   * 工具 / 注入都用它。会话设置了「可见范围」时以覆盖为准(不再并入默认集合)。
   * 没有显式覆盖时返回默认三路集合 —— 与默认可见域(`visibilityPolicy().source==='default'`)
   * 完全相同,所以"默认并没有限制"这句话在 0.20 之后不再成立。
   */
  resolveReadScopes(agent: unknown): MemoryScope[] {
    const explicit = this.visibleScopes(agent)
    // level='none' 时 visibleScopes 返回 undefined:不限制读取,继续用默认三路集合。
    if (explicit !== undefined) return explicit
    return this.defaultReadScopes(agent)
  }

  /**
   * 写入/删除护栏（0.20.0，0.23.0 起区分 read / write 状态）。
   *
   * - 作用域在范围内但 `write:false` → SCOPE_READ_ONLY，说明是「可写」开关关掉了；
   * - absolute 且作用域不在范围内 → SCOPE_NOT_WRITABLE，明确告诉 Agent 是绝对限制；
   * - normal 且作用域不在范围内 → VISIBILITY_APPROVAL_REQUIRED（工具层先审批）；
   * - none：不限制。
   */
  private assertOperable(agent: unknown, scope: MemoryScope): void {
    const decision = this.authorize(agent, { scope, action: 'write' })
    if (decision.allowed) return
    switch (decision.reason) {
      case 'SCOPE_ARCHIVED':
        throw memoryError('SCOPE_ARCHIVED', `作用域 ${scope} 已归档：作用域与记忆被冻结，恢复后即可继续读写。会话作用域恢复会话即复原；项目作用域在面板里解除归档即复原。`)
      case 'WRITE_DISABLED':
        throw memoryError('SCOPE_READ_ONLY', `作用域 ${scope} 在本会话记忆范围里被标记为「不可写」（可读/可写按钮），本次写入/删除没有执行。如需写入，请让用户打开该作用域的「可写」状态。`)
      case 'SCOPE_DISABLED':
        throw memoryError('SCOPE_DISABLED', `作用域 ${scope} 已被配置关闭，本次写入/删除没有执行。`)
      case 'ABSOLUTE_ISOLATION':
        throw memoryError('SCOPE_NOT_WRITABLE', `作用域 ${scope} 不在本会话可见范围内（限制等级：绝对限制），本次写入/删除没有执行。如需写入，请让用户调整「记忆范围」后重试。`)
      default:
        // normal 且作用域不在范围内：工具层会先审批，批准后带 visibilityApproved 再来。
        throw memoryError('VISIBILITY_APPROVAL_REQUIRED', `作用域 ${scope} 不在本会话的可操作范围内,需要用户审批`)
    }
  }

  async save(input: MemorySaveInput): Promise<MemoryRecord> {
    // 省略 scope 时按当前会话落点 —— 会话上下文必须**从调用方带进来**
    // (工具 handler 拿得到 exec.agent,provider 自己看不到)。
    const saveAgent = (input as MemorySaveInput & { agent?: unknown }).agent
    const requestedScope = input.scope ?? this.resolveWriteScope(saveAgent)
    const scope = this.canonicalScope(requestedScope)
    this.assertScopeAllowed(scope)
    // 写入护栏:可见范围 = 可操作范围。工具层在普通限制下会先审批,批准后带
    // `visibilityApproved` 再来;面板写入不带 agent,不受会话可见域约束(用户本人操作)。
    if (saveAgent !== undefined && (input as { visibilityApproved?: unknown }).visibilityApproved !== true) {
      this.assertOperable(saveAgent, scope)
    }
    // 0.7.0:项目作用域可以带一个显示名(别名)。同一路径同名幂等,不同路径同名拒绝。
    const requestedName = (input as MemorySaveInput & { name?: unknown }).name
    if (requestedName !== undefined && requestedName !== null && String(requestedName).trim() !== '') {
      if (!scope.startsWith('project:')) {
        throw memoryError('SCOPE_NAME_UNSUPPORTED', '只有项目作用域支持重命名(需要 path 或 project:<路径>)')
      }
      this.names.claim(scope, String(requestedName))
    }
    // 自定义 scope 的**新建**受 scopes.custom.max 限制;写已存在的 scope 不受限。
    this.assertCustomScopeBudget(scope)
    // 0.32.0：被屏蔽的作用域不再接受 Agent 写入 —— 写进去的记忆自己看不见，
    // 等于静默丢失。面板（不带 agent）不受此限：用户本人始终能往里写。
    if (saveAgent !== undefined && this.isScopeBlocked(saveAgent, scope)) {
      throw memoryError(
        'SCOPE_BLOCKED',
        `作用域 ${scope} 当前被屏蔽（检索与注入里看不到它），本次写入没有执行。如确需写入，请先解除屏蔽（面板「记录 → 作用域」里可以一键解除）。`,
      )
    }
    let content = input.content?.trim()
    if (!content) throw memoryError('CONTENT_EMPTY', 'content must be a non-empty string')
    if (content.length > this.cfg.maxRecordChars) {
      throw memoryError('CONTENT_TOO_LONG', `content exceeds ${this.cfg.maxRecordChars} chars`)
    }
    // 0.36.0：supersedes 的旧记录按**完整 id 跨作用域**查找 —— 新记录可以落在任意
    // 作用域去修正另一作用域里的旧记录（project / global / session / 自定义均可）。
    // 之前这里用 `this.store.scope(scope).records.get(id)` 只查新记录自己的 scope，
    // 跨作用域一律报 SUPERSEDES_UNKNOWN；findById 会扫描全部已加载/已发现的 scope。
    // 0.41.0：supersedes 可为 string | string[]。数组时逐个按完整 id 跨作用域查找，
    // **先全部校验通过再继续写盘**，任何一个 id 找不到都直接报错，绝不部分写入。
    const normalizedSupersedes = normalizeSupersedes(input.supersedes)
    if (typeof normalizedSupersedes === 'string') {
      if (!this.findById(normalizedSupersedes)) {
        throw memoryError('SUPERSEDES_UNKNOWN', `supersedes target ${normalizedSupersedes} not found in any scope`)
      }
    } else if (Array.isArray(normalizedSupersedes)) {
      for (const target of normalizedSupersedes) {
        if (!this.findById(target)) {
          throw memoryError('SUPERSEDES_UNKNOWN', `supersedes target ${target} not found in any scope`)
        }
      }
    }
    // 0.53.0：contradicts 目标按完整 id 跨作用域校验，任一找不到就拒绝（不部分写入）。
    const rawContradicts = (input as MemorySaveInput & { contradicts?: unknown }).contradicts
    if (Array.isArray(rawContradicts)) {
      for (const target of rawContradicts) {
        if (typeof target !== 'string' || target === '') {
          throw memoryError('CONTRADICTS_INVALID', 'contradicts 目标必须是完整的记录 id')
        }
        if (!this.findById(target)) {
          throw memoryError('CONTRADICTS_UNKNOWN', `contradicts target ${target} not found in any scope`)
        }
      }
    }
    // 状态型记忆(state)默认带 TTL:写入时算一次绝对 expiresAt,读取时只比较时间。
    // 显式 expiresAt 优先;ttlMs 对任何 kind 都生效(便于测试/特殊用途)。
    const timing = input as MemorySaveInput & { ttlMs?: unknown; expiresAt?: unknown }
    const explicitExpiresAt = typeof timing.expiresAt === 'number' && Number.isFinite(timing.expiresAt)
      ? timing.expiresAt
      : undefined
    const explicitTtl = typeof timing.ttlMs === 'number' && Number.isFinite(timing.ttlMs) && timing.ttlMs > 0
      ? timing.ttlMs
      : undefined
    const stateTtl = input.kind === 'state' ? this.injectSettings().state.ttlMs : undefined
    const expiresAt = explicitExpiresAt
      ?? (explicitTtl !== undefined ? Date.now() + explicitTtl
        : stateTtl !== undefined ? Date.now() + stateTtl : undefined)
    const saveInput = expiresAt !== undefined ? { ...input, expiredAt: expiresAt } : input
    // design §11: keep credentials out of the plaintext store and the embedder
    if (this.cfg.secrets.enabled) {
      const findings = scanSecrets(content)
      if (findings.length > 0) {
        if (this.cfg.secrets.mode === 'refuse') {
          throw memoryError('SECRET_DETECTED', `content matches credential denylist: ${[...new Set(findings.map((f) => f.kind))].join(', ')}`)
        }
        content = redactSecrets(content)
      }
    }
    // 0.24.0：自定义作用域的“创建”与“普通写入”分开判断。
    //   - Agent 新建自定义作用域必须带 scopeDescription（面板 / 导入等无 agent 路径不受限）；
    //   - 元数据存在但 status='pending'（上次初始化半途失败）时继续完成初始化；
    //   - 已有作用域带 scopeDescription = 更新用途，不写初始记忆。
    const initInput = input as MemorySaveInput & { scopeDescription?: unknown; scopeRule?: unknown }
    const description = normalizeScopeDescription(initInput.scopeDescription)
    const ruleText = typeof initInput.scopeRule === 'string' ? initInput.scopeRule.trim() : ''
    const metaBefore = this.meta.get(scope)
    const newCustom = isCustomScope(scope) && this.store.peek(scope) === undefined && metaBefore === undefined
    const pendingInit = metaBefore?.status === 'pending'
    const effectiveDescription = description !== '' ? description : (metaBefore?.description ?? '')
    const agentWrite = saveAgent !== undefined
    if ((newCustom || pendingInit) && agentWrite && effectiveDescription === '') {
      throw memoryError(
        'SCOPE_DESCRIPTION_REQUIRED',
        `新建自定义作用域 ${scope} 必须提供 scopeDescription（一句话说明这个作用域用来做什么）。`,
      )
    }
    if (effectiveDescription.length > MAX_SCOPE_DESCRIPTION_CHARS) {
      throw memoryError('SCOPE_DESCRIPTION_TOO_LONG', `作用域用途最多 ${MAX_SCOPE_DESCRIPTION_CHARS} 字`)
    }
    if (ruleText !== '' && ruleText.length > this.cfg.maxRecordChars) {
      throw memoryError('SCOPE_RULE_TOO_LONG', `scopeRule 超过 ${this.cfg.maxRecordChars} 字`)
    }
    const createdBy = agentWrite ? (this.rawSessionIdOf(saveAgent) ?? 'agent') : 'user'
    const carryInitial = (input as MemorySaveInput & { initial?: unknown }).initial === true
    const initialized = (newCustom || pendingInit) && effectiveDescription !== ''
    if (initialized) {
      // 先落 pending 元数据：进程在写记录途中退出时，下一次保存能识别并重试，
      // 目录工具也能看到“这个作用域正在初始化”。
      this.meta.put(scope, { description: effectiveDescription, createdBy, status: 'pending' })
    } else if (description !== '' && (metaBefore === undefined || description !== metaBefore.description)) {
      this.meta.put(scope, { description, createdBy: metaBefore?.createdBy ?? createdBy, status: 'ready' })
    }

    // 0.35.0：保存前校验钩子。**在真正写盘之前**跑，脚本可以否决这次保存。
    //   崩溃/超时的钩子不会阻断（见 hooks.ts 文件头第 3 条）；只有脚本明确返回
    //   ok:false 才是"规则说不合规"。
    const hookSettings = this.hookSettings()
    const draft = {
      scope,
      kind: String(input.kind ?? 'note'),
      content,
      tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
      importance: typeof input.importance === 'number' ? input.importance : 0.8,
    }
    if (hookSettings.enabled) {
      const outcomes = this.runHooks('before-save', {
        memory: {
          ...draft,
          // 0.41.0：钩子看到的是规整后的实际值（string 或去重后的 string[]；空数组视为未传）。
          ...(normalizedSupersedes !== undefined ? { supersedes: normalizedSupersedes } : {}),
          ...(input.expiredAt !== undefined ? { expiresAt: input.expiredAt } : {}),
        },
        ...(typeof (input as { hookTool?: unknown }).hookTool === 'string'
          ? { tool: (input as { hookTool?: string }).hookTool as string }
          : {}),
        ...(saveAgent !== undefined && this.rawSessionIdOf(saveAgent) !== undefined
          ? { sessionId: this.rawSessionIdOf(saveAgent) as string }
          : {}),
      })
      const veto = outcomes.find((outcome) => outcome.error === undefined && !outcome.ok)
      if (veto !== undefined) {
        const why = veto.message !== undefined && veto.message !== '' ? veto.message : '内容不符合规则记忆的要求'
        // 0.35.3：把关联的规则记忆 id 自动带进报错。钩子只是规则的执行体，
        // 模型看到"哪个校验器拒了"还不够 —— 它要能立刻取规则全文才能改对，
        // 否则只能靠脚本 message 里那几句话猜。
        const ruleId = veto.hook.ruleId
        const ruleLine = ruleId !== undefined && ruleId !== ''
          ? `\n关联规则记忆：${ruleId}（用 memory_get("${ruleId.slice(0, 8)}") 取全文，按规则改好后重试）。`
          : ''
        throw memoryError(
          'HOOK_REJECTED',
          `记忆未保存：钩子「${veto.hook.name}」判定不符合要求 —— ${why}${ruleLine}\n`
          + '按提示改好 content 后重新调用 memory_save（这不是权限问题，不需要审批）。',
        )
      }
    }

    let record: MemoryRecord
    try {
      const saved = this.store.save(
        { ...saveInput, scope, content, ...(initialized || carryInitial ? { initial: true } : {}) },
        { importance: input.source?.origin === 'auto' ? 0.4 : 0.8, source: { origin: 'explicit' } },
      )
      record = saved.record
      // 初始规则：只有初始化流程（新作用域 / 半途重试）才写；普通写入带 scopeRule 不生效。
      if (initialized && ruleText !== '') {
        const ruleSaved = this.store.save(
          { ...saveInput, scope, kind: 'rule', content: ruleText, tags: ['scope-init'], initial: true },
          { importance: 0.8, source: { origin: 'explicit' } },
        )
        void this.embedRecord(ruleSaved.record).catch(() => {})
      }
      if (initialized) {
        this.meta.put(scope, { description: effectiveDescription, createdBy: metaBefore?.createdBy ?? createdBy, status: 'ready' })
      }
    } catch (error) {
      // 保留 pending 元数据（而不是删掉）：下一次保存可以接着完成初始化，
      // 目录工具也能明确看到这个作用域尚未就绪。
      throw error
    }
    void this.embedRecord(record).catch(() => {})
    this.store.scheduleFlush()
    // 0.35.0：保存后观察钩子。**不阻断、不改写** —— 记录已经落盘，这里只让脚本
    // 记录/附注；脚本崩溃只写日志，连告警都不回给模型（避免污染工具结果）。
    if (hookSettings.enabled) {
      try {
        this.runHooks('after-save', {
          memory: {
            id: record.id,
            scope: record.scope,
            kind: record.kind,
            content: record.content,
            tags: Array.isArray(record.tags) ? record.tags.map(String) : [],
            importance: record.importance,
            ...(record.triggers !== undefined ? { triggers: record.triggers } : {}),
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
            ...(record.expiredAt !== undefined ? { expiresAt: record.expiredAt } : {}),
            ...(record.supersedes !== undefined ? { supersedes: record.supersedes } : {}),
            ...(record.initial === true ? { initial: true } : {}),
          },
        })
      } catch { /* 观察者的失败绝不能影响已完成的保存 */ }
    }
    return record
  }

  private async embedRecord(record: MemoryRecord): Promise<void> {
    if (!this.cfg.vector.enabled || !this.cfg.vector.configured) return
    const s = this.store.scope(record.scope)
    // save-time budget: one full record, much slower than a search query
    // 记录按"文档"嵌入:有些模型(nomic/e5)要求文档与查询带不同前缀,不带质量会掉。
    const vec = await this.embed.embed([`${this.cfg.vector.documentPrefix ?? ''}${record.content}`], undefined, { timeoutMs: this.cfg.vector.writeTimeoutMs }).catch(() => null)
    if (vec?.[0]) s.appendVector(record.id, normalizeInPlace(vec[0]))
    else s.embedPending.add(record.id) // backfill queue; the retry timer drains it
  }

  /**
   * Retry pending embeddings in batches; returns number embedded.
   * Batches are bounded by count AND total characters, and use the backfill
   * budget: full record contents on CPU take seconds per batch, so the
   * interactive timeout would abort every attempt.
   */
  async backfillEmbeddings(): Promise<number> {
    if (!this.cfg.vector.enabled || !this.cfg.vector.configured) return 0
    if (!this.embed.isHealthy) return 0
    let done = 0
    for (const s of this.store.allScopes()) {
      if (s.embedPending.size === 0) continue
      const texts: string[] = []
      const valid: string[] = []
      let chars = 0
      for (const id of s.embedPending) {
        if (valid.length >= this.cfg.vector.backfillBatchSize) break
        const t = s.records.get(id)?.content
        if (!t) continue
        if (valid.length > 0 && chars + t.length > this.cfg.vector.backfillMaxChars) break
        texts.push(`${this.cfg.vector.documentPrefix ?? ''}${t}`)
        valid.push(id)
        chars += t.length
      }
      if (texts.length === 0) continue
      const vecs = await this.embed.embed(texts, undefined, { timeoutMs: this.cfg.vector.backfillTimeoutMs }).catch(() => null)
      if (!vecs) return done
      for (let i = 0; i < valid.length; i++) {
        if (s.records.has(valid[i]!) && vecs[i]) s.appendVector(valid[i]!, normalizeInPlace(vecs[i]!))
        s.embedPending.delete(valid[i]!)
        done++
      }
    }
    return done
  }

  /**
   * 编辑之后立即重建**这一条**的向量，不等 60s 的回填窗口。
   * 旧向量同时从内存与磁盘作废（vectorsDirty），失败则留在 pending 里由重试兜底 ——
   * 绝不能让"新内容 + 旧向量"在重启后被当成已嵌入。
   */
  async reindexRecord(scope: MemoryScope, id: string): Promise<boolean> {
    if (!this.cfg.vector.enabled || !this.cfg.vector.configured) return false
    const s = this.store.peek(scope)
    const record = s?.records.get(id)
    if (!s || !record) return false
    s.vectors.delete(id)
    s.vectorsDirty = true
    s.embedPending.add(id)
    try {
      await this.embedRecord(record)
    } catch { /* 失败留给重试定时器 */ }
    if (!s.vectors.has(id)) return false
    s.embedPending.delete(id)
    this.store.scheduleFlush()
    return true
  }

  /**
   * 作废全部向量并按当前模型重新嵌入。给"换模型残留了旧向量 / 怀疑向量有问题"用:
   * 同步部分只清空 + 排队,真正的重嵌在后台跑(别让 HTTP 等几分钟)。
   * 返回排队条数;进度由面板的「待嵌入」计数与自动刷新体现。
   */
  reindexAll(): { total: number; queued: number } {
    if (!this.cfg.vector.enabled || !this.cfg.vector.configured) return { total: 0, queued: this.pendingEmbedCount }
    this.discoverScopes()
    let total = 0
    for (const s of this.store.allScopes()) {
      for (const id of s.records.keys()) {
        s.vectors.delete(id)
        s.embedPending.add(id)
        total += 1
      }
      s.vectorsDirty = true
    }
    this.store.scheduleFlush()
    void this.backfillAll({ throttleMs: 50 }).catch(() => { /* 失败留给 60s 重试 */ })
    return { total, queued: this.pendingEmbedCount }
  }

  /**
   * First-fill: embed the ENTIRE backlog (unlike backfillEmbeddings' single
   * batch per scope), in throttled batches so a big import does not hammer
   * llama-server or block the caller. Yields to the event loop between
   * batches and stops early on abort/unhealthy embedder.
   */
  async backfillAll(opts: { signal?: AbortSignal; throttleMs?: number } = {}): Promise<number> {
    const throttle = opts.throttleMs ?? 50
    let done = 0
    while (!opts.signal?.aborted) {
      const n = await this.backfillEmbeddings()
      done += n
      if (n === 0) break // per-scope batch was empty → backlog drained
      if (!this.embed.isHealthy) break
      await new Promise((r) => setTimeout(r, throttle))
    }
    return done
  }

  async search(query: MemoryQuery): Promise<MemoryHit[]> {
    // 多 scope 合并由调用方显式给出(工具层传"会话 + 项目 + global");宿主类型里的
    // MemoryQuery 只有单值 scope,所以这里按结构化读一次可选数组,保持原语义不变。
    const queryScopes = (query as MemoryQuery & { scopes?: MemoryScope[] }).scopes
    // 显式空集合 = 什么都不允许读(会话可见范围把所有勾选项都禁用了)。不能退回
    // 默认项目 + global,否则"看不见任何范围"反而会搜出默认范围的记录。
    if (query.scope === undefined && queryScopes !== undefined && queryScopes.length === 0) return []
    const topK = query.topK ?? this.cfg.topK
    const recallN = query.recallN ?? this.cfg.recallN
    const now = Date.now()
    const queryTokens = [...new Set(tokenize(query.text))]
    // 面板的语义检索复用这条流水线,但它是"看一眼"的浏览:不写访问计数,也不在
    // 没有任何向量时白跑一次嵌入请求。这两个开关只给面板的 searchForPanel 用,
    // 工具 / 注入调用不会传。
    const internal = query as MemoryQuery & { touch?: boolean; vector?: boolean; includeSuperseded?: boolean; includeExpired?: boolean; kinds?: Record<string, readonly string[]>; agent?: unknown; sessionId?: string }
    const allowVector = internal.vector !== false && this.cfg.vector.enabled && this.cfg.vector.configured
    const includeSuperseded = internal.includeSuperseded === true
    const includeExpired = internal.includeExpired === true
    // 注入侧按可见域的类型白名单检索(scope → 允许的类型;未列出的 scope 不限制)。
    // 工具侧不传 kinds:它需要看到范围外命中,才能发起审批。
    const kindFilter = internal.kinds === undefined
      ? undefined
      : (scope: string, kind: string): boolean => {
          const allowed = internal.kinds![this.canonicalScope(scope)]
          return allowed === undefined || allowed.length === 0 || allowed.includes(kind)
        }

    // 0.32.0：屏蔽。检索侧按调用方给的 agent 解析（工具 / 面板），注入侧退化为
    // 「会话链 + 本次召回的作用域集合」—— 屏蔽的作用域连候选都不进，恢复屏蔽后
    // 不需要重建任何索引。
    const blockedFilter = this.blockFilter({
      ...(internal.agent !== undefined ? { agent: internal.agent } : {}),
      ...(internal.sessionId !== undefined ? { sessionId: internal.sessionId } : {}),
      ...(queryScopes !== undefined ? { scopes: queryScopes } : query.scope !== undefined ? { scopes: [query.scope] } : {}),
    })

    // 候选 scope:显式 pin(单值)优先;否则用调用方给的合并集合(query.scopes,
    // 工具 / 注入传"会话 + 项目 + global");两者都没有才退回旧的 project + global。
    // `peek` 而不是 `scope`:读路径不创建,不存在的 scope 直接跳过。
    const wanted: MemoryScope[] = (query.scope
      ? [query.scope]
      : (queryScopes ?? []).length > 0
        ? queryScopes!
        : [this.defaultProjectScope, 'global']).map((scope) => this.canonicalScope(scope))
    const stores: { store: ScopeStore; scope: MemoryScope; isGlobal: boolean }[] = []
    const seen = new Set<MemoryScope>()
    const archivedScopes = this.archivedScopeKeys()
    for (const scope of wanted) {
      if (seen.has(scope)) continue // 按 scope key 去重(也顺手消掉 defaultScope==='global' 时的重复 push)
      seen.add(scope)
      // 0.30.0：归档会话作用域在归档期间**完全不参与检索** —— 连词法/向量候选都不进，
      // 这样恢复会话后不需要重建任何索引，记忆原样回来。
      if (archivedScopes.has(scope)) continue
      const store = this.store.peek(scope)
      if (!store) continue
      stores.push({ store, scope, isGlobal: scope === 'global' })
    }

    // 退役(superseded)记录默认不参与召回:它们只是被新记录修正过的历史版本,
    // 继续返回会让模型拿旧结论当现行事实。memory_get(id)/面板历史仍可直接取。
    // 0.36.0：跨作用域修正后，修正版可能不在本次搜索的 scopes 里（例如修正版落
    // global、旧记录在 project），所以退役 id 必须扫全部 scope，不能只看 stores。
    const retired = new Set<string>(this.supersededIds())

    // --- channel 1: lexical recall, scored per scope with local IDF ---
    type Cand = { record: MemoryRecord; recallScore: number; isGlobal: boolean }
    const candidates = new Map<string, Cand>()
    for (const { store, isGlobal } of stores) {
      const all = [...store.records.values()]
      // 词法通道把标签也当可检索文本:自动召回用标签做触发词时,记忆正文里
      // 不一定出现这个标签(例如 tags=['release'] 但正文是中文),不并进来就搜不到。
      const searchableText = (record: MemoryRecord): string =>
        `${record.content} ${(record.tags ?? []).join(' ')}`
      const tokenSets = all.map((r) => new Set(tokenize(searchableText(r))))
      const stats = buildStats(tokenSets)
      for (let i = 0; i < all.length; i++) {
        const rec = all[i]!
        if (!includeExpired && rec.expiredAt && rec.expiredAt < now) continue
        if (!includeSuperseded && retired.has(rec.id)) continue
        if (kindFilter !== undefined && !kindFilter(rec.scope, rec.kind)) continue
        if (blockedFilter !== undefined && blockedFilter({ id: rec.id, scope: rec.scope })) continue
        const lex = lexicalScore(queryTokens, tokenSets[i]!, stats)
        if (lex <= 0) continue
        // Weak-only overlap (no shared word/bigram) must clear the "real hit"
        // floor, not the permissive threshold — kills single-char collisions.
        // 阈值只分两档:global 用 globalThreshold,其余(session / project / 自定义)用
        // projectThreshold —— 不新增配置项。
        const floor = isGlobal ? this.cfg.globalThreshold : this.cfg.projectThreshold
        const effective = hasStrongHit(queryTokens, tokenSets[i]!) ? floor : Math.max(floor, REAL_HIT_FLOOR)
        if (lex < effective) continue
        candidates.set(rec.id, { record: rec, recallScore: lex, isGlobal })
      }
    }

    // --- channel 2: vector recall over embedded records ---
    // Skipped entirely when no backend is configured (lexical recall above
    // already produced the candidates; a request here would just fail).
    const qvec = allowVector
      ? await this.embed.embed([`${this.cfg.vector.queryPrefix ?? ''}${query.text}`], query.signal).catch(() => null)
      : null
    if (qvec?.[0]) {
      const vectorScores = new Map<string, number>()
      for (const { store } of stores) {
        for (const [id, vec] of store.vectors) {
          if (!store.records.has(id)) continue
          const sim = cosine(qvec[0]!, vec)
          if (sim >= this.cfg.vector.minScore) vectorScores.set(id, sim)
        }
      }
      for (const [id, sim] of vectorScores) {
        if (!includeSuperseded && retired.has(id)) continue
        const existing = candidates.get(id)
        if (existing) {
          existing.recallScore = Math.max(existing.recallScore, sim) // best channel wins
          continue
        }
        const rec = this.findById(id)
        if (!rec) continue
        if (!includeExpired && rec.expiredAt !== undefined && rec.expiredAt < now) continue
        if (kindFilter !== undefined && !kindFilter(rec.scope, rec.kind)) continue
        if (blockedFilter !== undefined && blockedFilter({ id: rec.id, scope: rec.scope })) continue
        if (!(rec.scope === 'global' && sim < this.cfg.globalThreshold)) {
          candidates.set(id, { record: rec, recallScore: sim, isGlobal: rec.scope === 'global' })
        }
      }
    }

    // shape with recency/importance, sort, cut
    const shape = (c: Cand): number =>
      recordScore(c.recallScore, c.record.importance, c.record.accessCount, c.record.lastAccessedAt, {
        now,
        halfLifeDays: this.cfg.halfLifeDays,
        superseded: retired.has(c.record.id),
      })

    // 稳定 tie-break:同分时 session > project > 自定义 > global,再同分按 record id ——
    // 否则 Map 的插入顺序(取决于 scope 顺序)会让同一查询在不同进程间给出不同结果。
    const ranked = [...candidates.values()]
      .sort((a, b) => shape(b) - shape(a)
        || scopeTier(a.record.scope) - scopeTier(b.record.scope)
        || a.record.id.localeCompare(b.record.id))
      .slice(0, recallN)

    // --- channel 3: LLM rerank (optional; any skip/failure keeps recall order) ---
    // 键必须是 **record.id**。这里曾经写成 `c.id`(Cand 上没有 id 字段),所有候选都落到
    // 同一个 `undefined` 键上:排序数组本身是对的,但每条命中拿到的都是最后一个候选的
    // 分数(面板上表现为「每条相关度都一样」),重排的候选 id 也全成了 undefined。
    const finalScores = new Map<string, number>(ranked.map((c) => [c.record.id, shape(c)]))
    if (this.cfg.llm.enabled && this.llmInvoke && ranked.length >= 2) {
      const asCands = ranked.map((c) => ({ id: c.record.id, content: c.record.content, recallScore: finalScores.get(c.record.id)! }))
      const cacheKey = RerankCache.key(query.text, ranked.map((c) => c.record.id), this.cfg.llm.model)
      let outcome = this.rerankCache.get(cacheKey)
      if (!outcome) {
        outcome = await rerank({
          invoke: this.llmInvoke,
          cfg: this.cfg.llm,
          query: query.text,
          candidates: asCands,
          budget: this.rerankBudget,
          signal: query.signal,
        })
        if (outcome) this.rerankCache.set(cacheKey, outcome)
      }
      if (outcome) {
        for (const { id, score } of blendScores(asCands, outcome, this.cfg.llm.weight)) {
          finalScores.set(id, score)
        }
      }
      // 重排必须能改变顺序,否则它只改了显示分数、召回序列原样输出。没有重排时
      // finalScores 就等于 shape(),这个二次排序与原顺序完全一致(同一套 tie-break)。
      ranked.sort((a, b) => finalScores.get(b.record.id)! - finalScores.get(a.record.id)!
        || scopeTier(a.record.scope) - scopeTier(b.record.scope)
        || a.record.id.localeCompare(b.record.id))
    }

    const hits: MemoryHit[] = ranked.map((c) => ({
      record: internal.touch === false ? c.record : touch(c.record),
      score: round4(finalScores.get(c.record.id)!),
    }))

    this.store.scheduleFlush()
    return hits.slice(0, topK)
  }

  /**
   * 面板「语义检索」:和 memory_search 走**同一套**双通道召回与打分(向量 + 词法 +
   * 可选重排),区别只有两点:
   *   1. 只读浏览器:不 `touch` 记录(访问计数/最近访问时间是检索排序的输入,
   *      面板里浏览一次不该把排序带偏);
   *   2. 报告这一次向量通道到底有没有参与 —— 面板得如实写「语义排序」还是
   *      「向量没跑起来,按关键词排」,而不是把词法结果冒充语义结果。
   *
   * `scopes` 由面板显式给出(全部作用域或下拉选中的那个),不做"默认项目"回退。
   */
  async searchForPanel(input: { text: string; scopes: MemoryScope[]; topK?: number }): Promise<PanelSearchResult> {
    const scopes: MemoryScope[] = []
    const seen = new Set<MemoryScope>()
    let total = 0
    let embedded = 0
    for (const raw of input.scopes) {
      const scope = this.canonicalScope(raw)
      if (seen.has(scope)) continue
      seen.add(scope)
      const store = this.store.peek(scope) // 只读:不创建 scope
      if (!store) continue
      scopes.push(scope)
      total += store.records.size
      embedded += store.vectors.size
    }
    const configured = this.cfg.vector.enabled && this.cfg.vector.configured
    // 空集合不能交给 search():它在 scopes 为空时会退回"默认项目 + global",
    // 那等于用户点了一个不存在的 scope 却搜出别的 scope 的记录。
    if (scopes.length === 0) {
      return {
        hits: [],
        mode: 'lexical',
        reason: 'no-records',
        embedded: 0,
        total: 0,
      }
    }
    // 没有向量 / 嵌入服务已被熔断时不要白打一次请求:直接走词法通道。
    const vector = configured && embedded > 0 && this.embed.isHealthy
    const hits = await this.search({
      text: input.text,
      scopes,
      topK: input.topK ?? 20,
      // 面板是**历史浏览器**:退役/过期记录也要能搜到,否则用户无法从面板确认旧版本。
      includeSuperseded: true,
      includeExpired: true,
      vector,
      touch: false,
    } as MemoryQuery & { vector: boolean; touch: boolean; includeSuperseded: boolean; includeExpired: boolean })
    // 嵌入请求失败会被 EmbedClient 熔断(markDown),所以"跑完还健康"就等于向量通道
    // 真的产出了分数;否则这次只能算词法排序。
    const vectorRan = vector && this.embed.isHealthy
    return {
      hits,
      mode: vectorRan ? 'vector' : 'lexical',
      ...(vectorRan ? {} : { reason: !configured ? 'vector-disabled' as const : total === 0 ? 'no-records' as const : embedded === 0 ? 'no-vectors' as const : 'embed-failed' as const }),
      embedded,
      total,
    }
  }

  private findById(id: string): MemoryRecord | undefined {
    for (const s of this.store.allScopes()) {
      const r = s.records.get(id)
      if (r) return r
    }
    return undefined
  }

  /**
   * 删除记录。`agent` + 未审批时按可见域护栏处理(0.20.0):
   * 范围外一律**当作不存在** —— id 找不到、query 没有匹配,不泄露"被限制";
   * 普通限制下工具层会先审批,批准后带 `visibilityApproved` 再调进来。
   */
  async forget(input: {
    id?: string
    query?: string
    scope?: MemoryScope
    scopes?: MemoryScope[]
    agent?: unknown
    visibilityApproved?: boolean
  }): Promise<{ removed: number; ids: string[] }> {
    const guardAgent = input.agent
    const approved = input.visibilityApproved === true
    const operable = (scope: MemoryScope): boolean =>
      guardAgent === undefined || approved || this.isScopeOperable(guardAgent, scope)
    const ids: string[] = []
    if (input.id) {
      // 按 id 删除天然跨 scope:调用方给的是精确 id,不存在误删别的 scope 的风险。
      for (const s of this.store.allScopes()) {
        if (!operable(s.scope)) continue
        if (s.remove(input.id)) ids.push(input.id)
      }
      if (ids.length === 0) throw memoryError('RECORD_NOT_FOUND', `id ${input.id} not found`)
    } else if (input.query) {
      // 按 query 删除的默认范围由工具层显式给出(默认只有当前会话);这里不再回退到
      // provider 的默认 scope —— 那正是"以为删了会话记忆、其实删了 global"的来源。
      const targets = (input.scope !== undefined
        ? [input.scope]
        : (input.scopes ?? []).length > 0
          ? input.scopes!
          : [this.defaultProjectScope]).map((scope) => this.canonicalScope(scope))
      const seen = new Set<MemoryScope>()
      for (const scope of targets) {
        if (seen.has(scope)) continue
        seen.add(scope)
        if (!operable(scope)) continue
        const store = this.store.peek(scope) // 读/删路径不创建
        if (!store) continue
        const hit = this.store.findIdsByQuery(scope, input.query)
        for (const id of hit) if (store.remove(id)) ids.push(id)
      }
      if (ids.length === 0) throw memoryError('RECORD_NOT_FOUND', `no record matching query in ${targets.join(', ')}`)
    } else {
      throw memoryError('RECORD_NOT_FOUND', 'forget requires id or query')
    }
    this.store.scheduleFlush()
    return { removed: ids.length, ids }
  }

  /**
   * 列记录。显式 scope 只列它;`scopes` 数组用于"全部作用域";两者都没有时退回项目 scope。
   * 一律走 `peek`,所以列一个不存在的 scope 只会得到空数组,不会造出文件。
   */
  async list(input: MemoryListInput = {}): Promise<MemoryRecord[]> {
    const internal = input as MemoryListInput & { includeExpired?: boolean; includeSuperseded?: boolean; agent?: unknown; sessionId?: string }
    // 注入侧(摘要)传入 agent 时按可见域的类型白名单过滤;工具侧不传,以便处理范围外审批。
    const visibleFilter = internal.agent !== undefined ? this.visibilityFilterFor(internal.agent) : undefined
    // 0.32.0：屏蔽（工具侧传 agent，注入侧传 sessionId + scopes）。
    const blockedFilter = this.blockFilter({
      ...(internal.agent !== undefined ? { agent: internal.agent } : {}),
      ...(internal.sessionId !== undefined ? { sessionId: internal.sessionId } : {}),
      ...(input.scope !== undefined ? { scopes: [input.scope] } : input.scopes !== undefined ? { scopes: input.scopes } : {}),
    })
    // 显式空集合 = 无可见范围(见 search 的同口径说明)。
    if (input.scope === undefined && input.scopes !== undefined && input.scopes.length === 0) return []
    const wanted = (input.scope !== undefined
      ? [input.scope]
      : (input.scopes ?? []).length > 0
        ? input.scopes!
        : [this.defaultProjectScope]).map((scope) => this.canonicalScope(scope))
    const seen = new Set<MemoryScope>()
    const stores: ScopeStore[] = []
    const archivedScopes = this.archivedScopeKeys()
    for (const scope of wanted) {
      if (seen.has(scope)) continue
      seen.add(scope)
      if (archivedScopes.has(scope)) continue
      const store = this.store.peek(scope)
      if (store) stores.push(store)
    }
    const retired = internal.includeSuperseded ? new Set<string>() : new Set(this.supersededIds(wanted))
    const now = Date.now()
    let records: MemoryRecord[] = []
    for (const store of stores) {
      for (const rec of store.records.values()) {
        if (retired.has(rec.id)) continue
        if (internal.includeExpired !== true && rec.expiredAt !== undefined && rec.expiredAt < now) continue
        records.push(rec)
      }
    }
    if (input.kind) records = records.filter((r) => r.kind === input.kind)
    // 0.43.0：时间筛选必须在 slice 之前，否则 limit 截的是全量头部，翻页拿不到正确窗口。
    const timeInput = internal as MemoryListInput & { since?: unknown; until?: unknown; timeField?: unknown }
    if (timeInput.since !== undefined || timeInput.until !== undefined) {
      const window = resolveTimeWindow({ since: timeInput.since, until: timeInput.until, timeField: timeInput.timeField })
      records = records.filter((r) => withinTimeWindow(r, window))
    }
    if (visibleFilter !== undefined) records = records.filter((r) => visibleFilter(r.scope, r.kind))
    if (blockedFilter !== undefined) records = records.filter((r) => !blockedFilter({ id: r.id, scope: r.scope }))
    records.sort((a, b) => b.updatedAt - a.updatedAt)
    return records.slice(0, input.limit ?? 50)
  }

  /**
   * 按 id 批量取记录(memory_get)。接受完整 id,也接受摘要里给出的前 8 位前缀
   * (前缀命中多条时全部返回,由调用方/模型自行判断)。取全文不需要再检索。
   */
  getByIds(ids: string[], agent?: unknown): MemoryRecord[] {
    this.discoverScopes()
    const scopes = this.store.allScopes()
    // 0.32.0：归档包含项目作用域（工作区被移除），不只是会话作用域。
    const archivedScopes = this.archivedScopeKeys()
    // 0.32.0：被屏蔽的记录不再按 id 取回（工具层还会单独给出 WITHHELD 说明，
    // 让模型知道"这条被我自己屏蔽了"，而不是当成记录不存在）。
    const blockedFilter = agent !== undefined ? this.blockFilter({ agent }) : undefined
    const out: MemoryRecord[] = []
    const seen = new Set<string>()
    for (const token of ids) {
      if (typeof token !== 'string' || token.length === 0) continue
      for (const s of scopes) {
        if (archivedScopes.has(s.scope)) continue
        for (const rec of s.records.values()) {
          if (seen.has(rec.id)) continue
          if (rec.id === token || rec.id.startsWith(token)) {
            if (blockedFilter !== undefined && blockedFilter({ id: rec.id, scope: rec.scope })) continue
            seen.add(rec.id)
            out.push(rec)
          }
        }
      }
    }
    return out
  }

  /**
   * 面板新建一条记忆 / 规则。scope 必须是**明确的键**(global / project:<路径> /
   * session:<id> / 自定义名)—— 面板拿不到会话上下文,'project'/'session' 这种
   * 相对写法没法解析,直接拒绝比猜一个错的强。
   */
  async createRecord(input: {
    scope?: string
    kind?: string
    content?: string
    tags?: string[]
    importance?: number
    ttlMs?: number
    expiresAt?: number
  }): Promise<MemoryRecord> {
    const normalized = normalizeScopeInput(input.scope)
    if (!normalized.ok) throw memoryError('SCOPE_INVALID', normalized.message)
    if (normalized.scope === undefined) {
      throw memoryError('SCOPE_INVALID', '面板写入需要明确的 scope(global / project:<路径> / session:<id> / 自定义名)')
    }
    return this.save({
      scope: normalized.scope as MemoryScope,
      kind: (input.kind ?? 'note') as MemoryRecord['kind'],
      content: String(input.content ?? ''),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
      ...(input.importance !== undefined ? { importance: input.importance } : {}),
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    } as MemorySaveInput)
  }

  /**
   * 面板编辑（0.23.0）：**不原地改旧记录**，而是新建一条修正版并在 `supersedes`
   * 指向旧记录。旧记录保留（面板历史 / memory_get 仍可取，检索默认隐藏它）。
   *
   * 返回 `{ record, superseded }`。内容为空 / 超长 / 命中凭据扫描时的行为与 save 一致。
   */
  async reviseRecord(input: {
    id: string
    content?: string
    kind?: string
    tags?: string[]
    importance?: number
    triggers?: string[]
    /** null = 清除过期时间；number = 绝对时间；省略 = 沿用旧记录。 */
    expiresAt?: number | null
    /** 相对有效期；仅在 expiresAt 未给出时生效。 */
    ttlMs?: number
  }): Promise<{ record: MemoryRecord; superseded: string }> {
    this.discoverScopes()
    let found: { store: ScopeStore; record: MemoryRecord } | undefined
    for (const store of this.store.allScopes()) {
      const record = store.records.get(input.id)
      if (record !== undefined) { found = { store, record }; break }
    }
    if (found === undefined) throw memoryError('RECORD_NOT_FOUND', `no record ${input.id}`)
    const { store, record: old } = found
    let content = input.content !== undefined ? String(input.content).trim() : old.content
    if (content === '') throw memoryError('CONTENT_EMPTY', 'content must be a non-empty string')
    if (content.length > this.cfg.maxRecordChars) {
      throw memoryError('CONTENT_TOO_LONG', `content exceeds ${this.cfg.maxRecordChars} chars`)
    }
    if (this.cfg.secrets.enabled) {
      const findings = scanSecrets(content)
      if (findings.length > 0) {
        if (this.cfg.secrets.mode === 'refuse') {
          throw memoryError('SECRET_DETECTED', `content matches credential denylist: ${[...new Set(findings.map((f) => f.kind))].join(', ')}`)
        }
        content = redactSecrets(content)
      }
    }
    const now = Date.now()
    const kind = (input.kind !== undefined ? String(input.kind) : old.kind) as MemoryRecord['kind']
    const next: MemoryRecord = {
      id: newId(),
      scope: old.scope,
      kind,
      content,
      tags: input.tags !== undefined ? input.tags.map(String) : [...old.tags],
      source: { origin: 'explicit' },
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
      accessCount: 0,
      importance: input.importance !== undefined
        ? Math.min(1, Math.max(0, Number(input.importance) || 0))
        : old.importance,
      supersedes: old.id,
    }
    const triggers = input.triggers !== undefined
      ? input.triggers.map(String)
      : (old as MemoryRecord & { triggers?: string[] }).triggers
    if (Array.isArray(triggers)) (next as MemoryRecord & { triggers?: string[] }).triggers = [...triggers]
    // 编辑初始记录 = 修正该作用域的“自我介绍”，来源标记要跟着走。
    if ((old as MemoryRecord & { initial?: unknown }).initial === true) {
      ;(next as MemoryRecord & { initial?: boolean }).initial = true
    }
    if (input.expiresAt === null) {
      // 显式清除:不设置 expiredAt。
    } else if (typeof input.expiresAt === 'number' && Number.isFinite(input.expiresAt)) {
      next.expiredAt = input.expiresAt
    } else if (typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0) {
      next.expiredAt = now + input.ttlMs
    } else if (old.expiredAt !== undefined) {
      next.expiredAt = old.expiredAt
    }
    store.insert(next)
    this.store.scheduleFlush()
    void this.embedRecord(next).catch(() => {})
    return { record: next, superseded: old.id }
  }

  /**
   * 0.53.0：反查「被哪条记录标记为冲突」——全作用域只读扫描，给面板与工具展示。
   * 返回 { 目标 id → 声明冲突的记录 id[] }；一条可被多条标记。
   */
  contradictsMap(): Record<string, string[]> {
    const out: Record<string, string[]> = {}
    for (const store of this.store.allScopes()) {
      for (const record of store.records.values()) {
        const ids = (record as MemoryRecord & { contradicts?: unknown }).contradicts
        if (!Array.isArray(ids)) continue
        for (const id of ids) {
          if (typeof id !== 'string' || id === '') continue
          if (!Array.isArray(out[id])) out[id] = []
          if (!out[id]!.includes(record.id)) out[id]!.push(record.id)
        }
      }
    }
    return out
  }

  /**
   * 0.53.0：单条 / 批量迁移——直接改记录本体所在 scope，不用 supersedes（不分裂版本）。
   * 保留原 id / 正文 / 时间戳 / 关系字段；向量维度匹配时一起搬，迁空的 scope 留待 flush 清理。
   * 按完整 id 在全部 scope 查找；目标 scope 必须已存在（不隐式创建新作用域）。
   */
  moveRecords(input: { ids: string[]; to: string }): { moved: string[]; missing: string[] } {
    const targetScope = this.canonicalScope(input.to)
    if (this.archivedScopeKeys().has(targetScope)) {
      throw memoryError('MOVE_TARGET_ARCHIVED', `target scope ${targetScope} is archived`)
    }
    // 目标 scope 可能还没加载（peek 只认已加载/已发现）：先发现，再按需创建。
    // 迁移本身就是一次写，落到新 scope 是合理的（与 save 新建作用域一致）。
    this.discoverScopes()
    const target = this.store.scope(targetScope)
    const moved: string[] = []
    const missing: string[] = []
    for (const token of input.ids) {
      if (typeof token !== 'string' || token === '') continue
      let found: { store: ScopeStore; record: MemoryRecord } | undefined
      for (const store of this.store.allScopes()) {
        const rec = store.records.get(token)
        if (rec !== undefined) { found = { store, record: rec }; break }
      }
      if (found === undefined) { missing.push(token); continue }
      const { store, record } = found
      if (store.scope === targetScope || target.records.has(record.id)) {
        // 已在目标 scope（或目标已有同 id）：只清源，避免重复。
        if (store.scope !== targetScope) store.remove(record.id)
        else moved.push(record.id)
        continue
      }
      target.insert({ ...record, scope: targetScope })
      const vector = store.vectors.get(record.id)
      if (vector !== undefined && vector.length === this.cfg.vector.dims) target.setVector(record.id, vector)
      store.remove(record.id)
      moved.push(record.id)
    }
    if (moved.length > 0) this.store.scheduleFlush()
    return { moved, missing }
  }

  /**
   * 导出全部记忆为**纯文本**文档(不含向量)。向量在导入时按当前模型重新算,
   * 所以换过模型也照样导得回去。
   */
  exportAll(now = Date.now()): {
    version: 1
    exportedAt: number
    records: Array<{
      scope: MemoryScope
      kind: string
      content: string
      tags: string[]
      importance: number
      createdAt: number
      updatedAt: number
      /** 流程触发词(0.15.1 起导出)。 */
      triggers?: string[]
      /** 状态记忆的过期时间(0.15.0 起导出)。 */
      expiredAt?: number
      /** 0.24.0：作用域初始化记录（来源标记，导出/导入后不能丢）。 */
      initial?: boolean
    }>
  } {
    this.discoverScopes()
    const records = []
    for (const s of this.store.allScopes()) {
      for (const rec of s.records.values()) {
        records.push({
          scope: rec.scope,
          kind: rec.kind,
          content: rec.content,
          tags: rec.tags,
          importance: rec.importance,
          createdAt: rec.createdAt,
          updatedAt: rec.updatedAt,
          ...(Array.isArray((rec as MemoryRecord & { triggers?: unknown }).triggers)
            ? { triggers: ((rec as MemoryRecord & { triggers?: unknown }).triggers as unknown[]).map(String) }
            : {}),
          ...(rec.expiredAt !== undefined ? { expiredAt: rec.expiredAt } : {}),
          ...((rec as MemoryRecord & { initial?: unknown }).initial === true ? { initial: true } : {}),
        })
      }
    }
    records.sort((a, b) => a.scope.localeCompare(b.scope) || a.createdAt - b.createdAt)
    return { version: 1, exportedAt: now, records }
  }

  /**
   * 导入文本记忆。逐条走 `save()`(凭据扫描 / 上限 / 去重 / 向量回填都在那条路上),
   * 所以导入的记录会自动按当前模型重新嵌入。返回计数,失败不中断其余条目。
   */
  async importRecords(input: unknown): Promise<{ imported: number; skipped: number; rejected: number; errors: string[] }> {
    const list = Array.isArray(input)
      ? input
      : (input && typeof input === 'object' && Array.isArray((input as { records?: unknown }).records))
        ? (input as { records: unknown[] }).records
        : null
    if (list === null) throw memoryError('IMPORT_INVALID', '导入格式不对:需要 {version, records:[...]} 或记录数组')
    if (list.length > 5000) throw memoryError('IMPORT_TOO_LARGE', `一次最多导入 5000 条(收到 ${list.length} 条)`)

    let imported = 0
    let skipped = 0
    let rejected = 0
    const errors: string[] = []
    for (const [index, raw] of list.entries()) {
      try {
        const rec = raw as {
          scope?: unknown; kind?: unknown; content?: unknown; tags?: unknown; importance?: unknown
          triggers?: unknown; expiredAt?: unknown; initial?: unknown
        }
        const content = typeof rec.content === 'string' ? rec.content : ''
        if (content.trim().length === 0) throw new Error('content 为空')
        const normalized = normalizeScopeInput(typeof rec.scope === 'string' ? rec.scope : undefined)
        if (!normalized.ok) throw new Error(normalized.message)
        if (normalized.scope === undefined) throw new Error('缺少明确的 scope')
        const scope = normalized.scope as MemoryScope
        if (this.store.hasContent(scope, content)) {
          skipped += 1
          continue
        }
        await this.save({
          scope,
          kind: (typeof rec.kind === 'string' && rec.kind.length > 0 ? rec.kind : 'note') as MemoryRecord['kind'],
          content,
          ...(Array.isArray(rec.tags) ? { tags: rec.tags.map(String) } : {}),
          ...(typeof rec.importance === 'number' ? { importance: rec.importance } : {}),
          ...(Array.isArray(rec.triggers) ? { triggers: rec.triggers.map(String) } : {}),
          ...(typeof rec.expiredAt === 'number' && Number.isFinite(rec.expiredAt) ? { expiresAt: rec.expiredAt } : {}),
          ...(rec.initial === true ? { initial: true } : {}),
        } as MemorySaveInput)
        imported += 1
      } catch (error) {
        rejected += 1
        if (errors.length < 20) errors.push(`#${index}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.store.scheduleFlush()
    return { imported, skipped, rejected, errors }
  }

  /** 规则条数(面板设置页显示;只数已加载/已发现的作用域,排除退役规则)。 */
  ruleStats(): { total: number; scopes: number } {
    this.discoverScopes()
    const retired = new Set(this.supersededIds())
    let total = 0
    let scopes = 0
    for (const s of this.store.allScopes()) {
      const n = [...s.records.values()].filter((r) => r.kind === 'rule' && !retired.has(r.id)).length
      if (n > 0) { total += n; scopes += 1 }
    }
    return { total, scopes }
  }

  /** 作用域别名（没有则 undefined，调用方回退到路径/键本身）。 */
  scopeName(scope: MemoryScope): string | undefined {
    return this.names.nameOf(scope)
  }

  /** 作用域用途等元数据（没有则 undefined；调用方按“未填写用途”处理）。 */
  scopeMeta(scope: MemoryScope): ScopeMeta | undefined {
    return this.meta.get(this.canonicalScope(scope))
  }

  /**
   * 写入 / 更新 / 清空作用域用途。**不会**创建记录，也不触发初始化；给面板、
   * `memory_scopes` 的 edit 动作与 memory_save 的 scopeDescription 用。
   *
   * 0.29.0：空白描述 = **清空**（保留元数据与 generation —— 删元数据会让按
   * generation 绑定的会话授权失效，所以清空只把 description 写成空串）。
   * 清空后目录按类型补默认描述，与"从没写过"的展示一致。
   */
  describeScope(scope: MemoryScope, description: string, by: string): ScopeMeta {
    const key = this.canonicalScope(scope)
    this.assertScopeAllowed(key)
    this.assertCustomScopeBudget(key)
    const text = typeof description === 'string' ? description.replace(/\s+/g, ' ').trim() : ''
    if (text.length > MAX_SCOPE_DESCRIPTION_CHARS) {
      throw memoryError('SCOPE_DESCRIPTION_TOO_LONG', `作用域用途最多 ${MAX_SCOPE_DESCRIPTION_CHARS} 字`)
    }
    return this.meta.put(key, { description: text, createdBy: by, status: 'ready' })
  }

  /**
   * 设置 / 移除作用域别名（0.29.0）。别名只影响**显示与引用**，不改变作用域键：
   * 项目键由工作区 ID 或旧目录决定，自定义作用域键是名字本身。
   *
   * - 非空名字 → `ScopeNames.claim`（统一校验、去重；重名报 SCOPE_NAME_TAKEN）；
   * - 空串 / undefined → 移除别名，显示名回退到键本身（项目路径 / 自定义名）；
   * - global 与 session 不支持别名：它们的显示名跟随类型与会话 id，改名只会让
   *   同一个域出现两种叫法，没有收益。
   */
  renameScope(scope: MemoryScope, name: string | undefined | null): { scope: MemoryScope; name?: string } {
    const key = this.canonicalScope(scope)
    this.assertScopeAllowed(key)
    const kind = scopeKind(key)
    if (kind === 'global' || kind === 'session') {
      throw memoryError('SCOPE_NAME_UNSUPPORTED', 'global 与 session 作用域不支持别名：它们的显示名跟随类型与会话 id（项目 / 自定义作用域可以设别名）')
    }
    const text = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : ''
    if (text === '') {
      this.names.release(key)
      return { scope: key }
    }
    return { scope: key, name: this.names.claim(key, text) }
  }

  /** 名字 → 作用域键：读路径允许直接用别名找作用域。 */
  scopeKeyForName(name: string): MemoryScope | undefined {
    // 0.55.0：真实作用域键优先于别名（与 canonicalScope 同一口径）。
    const real = this.realScopeKeyFor(name)
    if (real !== undefined) return real
    return this.names.scopeOf(name) as MemoryScope | undefined
  }

  /**
   * 这个字符串是否已经是一个**真实作用域键**（磁盘上有记录 / 有元数据 / 已加载）。
   *
   * 只认自定义作用域：`global` / `project:` / `session:` 有自己的前缀，构造上不可能
   * 与自定义名（禁止 ':'）撞车。命中返回该键，否则 undefined。
   *
   * 别名解析与 claim 都用它来保证"真实域优先于别名"，两者是同一个判定。
   */
  private realScopeKeyFor(name: string): MemoryScope | undefined {
    const bare = normalizeScopeKey(name)
    if (bare === '') return undefined
    if (bare === 'global' || bare.startsWith('project:') || bare.startsWith('session:')) return undefined
    // 已加载 / 磁盘上有记录：peek 无副作用，找不到就是 undefined。
    // store 在构造期最后才建好，而这个判定只在 claim / canonicalScope 的调用路径上
    // 才执行，那时 store 一定已经就位。
    if (this.store.peek(bare) !== undefined) return bare
    if (this.meta.has(bare)) return bare
    return undefined
  }

  /**
   * 作用域键归一:自定义名可能是别名 → 转回真实键;`project:<路径>` 统一路径写法;
   * 展示前缀 `custom:` 剥掉(0.26.0)。
   *
   * 项目键必须过 `canonicalWorkspacePath`:工具层的 `path`、模型显式给的
   * `project:D:/x`、面板 HTTP 写入都从这里落盘,同一个目录不能因为 `/` 与 `\` 的差别
   * 变成两个 scope(0.11.1;读路径的键来自 resolveCurrentScopes,也走同一套规范化)。
   */
  private canonicalScope(scope: MemoryScope): MemoryScope {
    scope = normalizeScopeKey(scope)
    if (scope === 'global' || scope.startsWith('session:') || scope.startsWith(WORKSPACE_PREFIX)) return scope
    if (scope.startsWith('project:')) {
      const path = scope.slice('project:'.length)
      if (path === '') return scope
      const canonicalPath = canonicalWorkspacePath(path)
      // 0.61.1：项目键的值**必须是绝对路径**。相对名/别名不是工作区，历史上
      // `project:rio-mem`（把项目别名套上 project: 前缀）被当成合法键落盘，
      // 显示名恰好与真实项目 `project:D:\repositories\rio-mem`（别名 rio-mem）
      // 撞成两个「project:rio-mem」，授权/记忆分裂到两个域。这里把这类值折叠回
      // 真实项目键：优先按别名找到的项目域，否则按 projectScopeIdentity 找到的
      // 既有绝对路径项目域；都找不到才保留原值（相对路径配置也会走这条路）。
      if (!isAbsoluteWorkspacePath(canonicalPath)) {
        const byAlias = this.names.scopeOf(path)
        if (byAlias !== undefined && scopeKind(byAlias) === 'project') return byAlias as MemoryScope
        const identity = projectScopeIdentity(canonicalPath)
        if (identity !== canonicalPath) {
          for (const existing of this.knownScopes()) {
            if (!existing.startsWith('project:')) continue
            if (projectScopeIdentity(existing.slice('project:'.length)) === identity) return existing
          }
        }
      }
      const canonical = canonicalPath
      return (canonical === path ? scope : `project:${canonical}`) as MemoryScope
    }
    // 0.26.0:展示形式 `custom:<名字>` 与裸名是同一个作用域。旧数据(grants / visibility /
    // bindings)里若留下过带前缀的键,读的时候自动折回真实键,不再出现"幽灵授权"。
    const bare = scope
    const aliased = this.names.scopeOf(bare) as MemoryScope | undefined
    // 0.55.0：**真实作用域键优先于别名**。名字同时是自定义作用域键和别名的历史数据
    // （0.55.0 之前 claim 不拦）必须继续解析到那个真实的域 —— 否则该域的记录、授权、
    // 绑定会整体"消失"到别名目标上。只在真的存在别名时才多花一次磁盘判定。
    if (aliased !== undefined && aliased !== bare && this.realScopeKeyFor(bare) !== undefined) {
      return bare as MemoryScope
    }
    return aliased ?? (bare as MemoryScope)
  }

  /**
   * 作用域清单(名字 + 条数 + 待嵌入 + 最近活跃时间),给面板 /status 与 memory_list 的尾部清单用。
   *
   * 先 `discoverScopes()`:进程内 store 是懒加载的,只列"已加载"的 scope 会让面板/清单
   * 漏掉别的进程(上一次会话、另一个 agent)写下的作用域。
   * 排序键是"最近活跃"(`updatedAt`):面板据此只给最近活跃的前 N 个会话 scope 查标题。
   */
  scopeStats(): Array<{ scope: MemoryScope; name?: string; records: number; pendingEmbeds: number; updatedAt: number; archived?: boolean }> {
    this.discoverScopes()
    // 0.32.0：面板每次拉清单前对一次账（节流），工作区被删 / 重加立刻反映到归档状态。
    try { this.reconcileArchivedScopesNow() } catch { /* 对账失败不影响统计 */ }
    const archived = this.archivedScopeKeys()
    return this.store.allScopes()
      .map((s) => ({
        scope: s.scope,
        ...(this.names.nameOf(s.scope) !== undefined ? { name: this.names.nameOf(s.scope) } : {}),
        records: s.records.size,
        pendingEmbeds: s.embedPending.size,
        updatedAt: [...s.records.values()].reduce((max, r) => Math.max(max, r.updatedAt), 0),
        ...(archived.has(s.scope) ? { archived: true } : {}),
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.records - a.records || a.scope.localeCompare(b.scope))
  }

  /**
   * 作用域目录（memory_scopes list / 未来面板的“作用域”页）。
   *
   * 与 `scopeStats()` 的区别：这里回答的是“有哪些作用域、各自干什么、我现在能不能
   * 读/写/申请”，而不是“每个作用域有多少条”。三条语义写死：
   *   - 没有记录但有元数据的作用域也会出现（删光记录不等于作用域消失）；
   *   - 关闭的作用域类型（含 `customEnabled=false`）整条不出现；
   *   - `absolute` 下范围外条目的名字/用途仍可见，但 readable/writable/canRequest*
   *     全为 false —— 目录可见不等于正文可读，且 absolute 没有审批放行路径。
   */
  /**
   * 作用域初始化记录（`initial: true`）的目录视图。只给 normal / none 用；
   * absolute 由调用方跳过。正文截断到 800 字，每个作用域最多 3 条。
   */
  private initialRecordsOf(scope: MemoryScope, blocked?: (record: { id: string; scope: string }) => boolean): Array<{ id: string; kind: string; content: string; truncated?: boolean }> | undefined {
    const store = this.store.peek(scope)
    if (store === undefined) return undefined
    const out: Array<{ id: string; kind: string; content: string; truncated?: boolean }> = []
    for (const record of store.records.values()) {
      if ((record as MemoryRecord & { initial?: unknown }).initial !== true) continue
      if (blocked !== undefined && blocked({ id: record.id, scope: record.scope })) continue
      const content = record.content.trim()
      out.push({
        id: record.id,
        kind: record.kind,
        content: content.length > 800 ? `${content.slice(0, 800)}…` : content,
        ...(content.length > 800 ? { truncated: true } : {}),
      })
      if (out.length >= 3) break
    }
    return out.length > 0 ? out : undefined
  }

  scopeCatalog(agent: unknown): ScopeCatalogEntry[] {
    const policy = this.visibilityPolicy(agent)
    try { this.reconcileArchivedScopesNow() } catch { /* 对账失败不影响目录 */ }
    const stats = new Map(this.scopeStats().map((item) => [this.canonicalScope(item.scope), item]))
    const metas = new Map(this.meta.list().map((item) => [this.canonicalScope(item.scope), item]))
    const keys = new Set<MemoryScope>()
    for (const scope of this.baseDefaultScopes(agent)) keys.add(this.canonicalScope(scope))
    for (const scope of this.bindings.get(this.workspaceKeyFor(agent))) keys.add(this.canonicalScope(scope))
    for (const scope of stats.keys()) keys.add(this.canonicalScope(scope))
    for (const scope of metas.keys()) keys.add(scope)

    const out: ScopeCatalogEntry[] = []
    const evaluate = this.accessEvaluator(agent)
    const archivedScopes = this.archivedScopeKeys()
    // 0.32.0：屏蔽在目录里如实标出（blocked + 层级），而不是把作用域整个藏掉 ——
    // 模型需要看到"这个域是我自己屏蔽的，可以解除"，用户也需要在面板里找回它。
    const blocks = this.blocksFor(agent)
    const blockedScopes = new Map<string, BlockLevel>()
    for (const block of blocks) {
      if (block.scope === undefined) continue
      const key = this.canonicalScope(block.scope)
      // 工作区级比会话级"更重"：同一作用域两层都屏蔽时显示 workspace。
      if (blockedScopes.get(key) !== 'workspace') blockedScopes.set(key, block.level)
    }
    for (const scope of keys) {
      // 目录发现本身也是一条授权判定：作用域类型被关闭时连名字/用途都不出现。
      if (!evaluate({ scope, action: 'discover' }).allowed) continue
      const meta = metas.get(scope)
      const stat = stats.get(scope)
      const rule = policy.scopes.find((item) => this.canonicalScope(item.scope) === scope)
      const inScope = policy.level === 'none' || rule !== undefined
      // 别的会话的 session scope 默认不进目录：它们没有用途、也不该被 Agent 主动申请，
      // 全列出来只会把目录变成历史会话列表。有元数据（被人描述过）则保留。
      if (!inScope && meta === undefined && scopeKind(scope) === 'session') continue
      // 0.30.0：归档会话的作用域保留在目录里，但读写/申请全部冻结 —— 这不是权限
      // 边界，而是会话生命周期：恢复会话后自动复原，不需要任何额外操作。
      const archived = archivedScopes.has(scope)
      const blockedLevel = blockedScopes.get(scope)
      const readDecision = evaluate({ scope, action: 'read' })
      const writeDecision = evaluate({ scope, action: 'write' })
      const readable = !archived && readDecision.allowed
      const writable = !archived && writeDecision.allowed
      // 只有“整个作用域不在范围内”（SCOPE_NOT_IN_RANGE）才可申请；absolute 与
      // 用户显式关掉的 read/write 都不会 requestable；归档也不可申请。
      const canRequestRead = !archived && !readable && readDecision.requestable
      const canRequestWrite = !archived && !writable && writeDecision.requestable
      const accessStatus: ScopeCatalogEntry['accessStatus'] = archived
        ? 'archived'
        : !inScope
          // 范围外但已有会话授权：如实显示“可读 / 可写”，而不是继续标 restricted。
          ? readable && writable
            ? 'read-write'
            : readable
              ? 'read-only'
              : 'restricted'
          : policy.source === 'default'
            ? 'default'
            : readable && writable
              ? 'read-write'
              : readable
                ? 'read-only'
                : 'restricted'
      const name = meta?.name ?? this.names.nameOf(scope)
      const initialRecords = policy.level === 'absolute'
        ? undefined
        : this.initialRecordsOf(scope, this.blockFilter({ agent }))
      // 0.27.0：scope-meta 没写用途时按作用域类型给默认描述，
      // 让目录里每一条都自带「这个域是干什么的」。
      // 0.29.0：被显式清空（描述为空串）与从没写过同样处理，都回退到默认描述。
      const written = typeof meta?.description === 'string' ? meta.description.trim() : ''
      const description = written !== '' ? written : defaultScopeDescription(scope)
      // 0.59.0：判断这份用途是不是"模板文案"。系统自动建的会话作用域会把默认描述**原样
      // 写进** scope-meta（`createdBy: 'system'`），所以只看空串不够 —— 那一句在几百个
      // session 域里逐字相同，进检索面就是噪音。两条判据任一命中即视为 default：
      // 没写过（回落到默认描述），或写的就是该类型的默认描述 / 由系统写入。
      const descriptionSource: 'custom' | 'default' = written === ''
        || meta?.createdBy === 'system'
        || written === defaultScopeDescription(scope)
        ? 'default'
        : 'custom'
      out.push({
        scope,
        ...(name !== undefined ? { name } : {}),
        ...(description !== '' ? { description } : {}),
        descriptionSource,
        descriptionSource: written !== '' ? 'custom' : 'default',
        origin: meta?.origin ?? scopeKind(scope),
        ...(inScope || archived ? { records: stat?.records ?? 0 } : {}),
        inScope,
        readable,
        writable,
        canRequestRead,
        canRequestWrite,
        accessStatus,
        updatedAt: stat?.updatedAt ?? meta?.updatedAt ?? 0,
        ...(archived ? { archived: true, archivedKind: this.isArchivedSessionScope(scope) ? 'session' : 'project' } : {}),
        ...(blockedLevel !== undefined ? { blocked: true, blockedLevel } : {}),
        ...(initialRecords !== undefined ? { initialRecords } : {}),
      })
    }
    return out.sort((a, b) => Number(b.inScope) - Number(a.inScope)
      || (b.records ?? 0) - (a.records ?? 0)
      || b.updatedAt - a.updatedAt
      || a.scope.localeCompare(b.scope))
  }

  /**
   * 发现磁盘上的 scope(带时间缓存)。面板每次 /status、每次 memory_list 都要一份完整
   * 清单,而 discovery 要读每个文件的第一条记录 —— 限流到最短 3 秒一次,既保证清单够新,
   * 也不至于把 projects/ 目录读成热路径(面板侧还有一层同样时长的缓存,旧 provider 也能受益)。
   */
  /**
   * 当前进程已知的 scope 键:**只读**,不触发发现(要完整清单用 discoverScopes()/scopeStats())。
   */
  knownScopes(): MemoryScope[] {
    return this.store.allScopes().map((s) => s.scope)
  }

  /**
   * 发现磁盘上的 scope(带时间缓存)。面板每次 /status、每次 memory_list 都要一份完整
   * 清单,而 discovery 要读每个文件的第一条记录 —— 限流到最短 3 秒一次,既保证清单够新,
   * 也不至于把 projects/ 目录读成热路径(面板侧还有一层同样时长的缓存,旧 provider 也能受益)。
   */
  discoverScopes(): MemoryScope[] {
    const now = Date.now()
    if (this.discoveredAt === 0 || now - this.discoveredAt >= DISCOVER_TTL_MS) {
      this.discoveredAt = now
      try {
        this.store.loadDiscovered()
      } catch {
        // 发现失败不影响读写,清单里少几个而已
      }
      try {
        this.reconcileScopes()
      } catch {
        // 合并失败同样不影响读写:留着两个 scope 也比丢数据强
      }
    }
    return this.knownScopes()
  }

  /**
   * 把"同一个目录的不同写法"合并成一个项目作用域(0.11.1,每个进程只跑一次)。
   *
   * 0.7.0 引入 `memory_save({ path })` 之后, `D:/repositories/x` 与 `D:\repositories\x`
   * 会落成两个 scope 文件;工作区里的会话用宿主给的 `header.cwd`,于是另一份里的记忆
   * 永远读不到(面板里还会看到两个同名作用域)。写入侧已在 `canonicalScope` 统一写法,
   * 这里负责把**历史数据**并到规范键上:
   *   - 同组的判定走 `projectScopeIdentity`(Windows 盘符路径再折叠大小写,POSIX 不动);
   *   - 目标键优先选"写法已经规范"的那一个,其次记录多的(稳定时按键名);**只有变体存在时
   *     改名**到规范键(否则会话读规范键、永远看不到这份记忆);
   *   - 记录按 id 并入目标(目标已有同 id 就跳过);向量长度与当前配置一致时一起搬;
   *   - 别名跟着走(目标没有别名时才接管),迁空的 scope 由 flush 顺手删掉文件。
   * 多进程并发时,flush 的"锁内重新读盘 + 只合并本进程增量"兜底:这里只发 upsert/delete,
   * 不会把别的进程刚写的内容覆盖掉。
   */
  reconcileScopes(): { merged: number } {
    if (this.scopesReconciled) return { merged: 0 }
    this.scopesReconciled = true
    // 直接调用(装配期)时还没有发现过磁盘 scope:先发现,否则只能看到已加载的那两个,
    // 合并会漏、而且这唯一一次机会被浪费掉。
    if (this.discoveredAt === 0) {
      this.discoveredAt = Date.now()
      try {
        this.store.loadDiscovered()
      } catch {
        // 发现失败:清单少几个,不影响读写
      }
    }
    const groups = new Map<string, { scope: MemoryScope; store: ScopeStore; records: number; canonicalTarget: MemoryScope }[]>()
    for (const store of this.store.allScopes()) {
      if (!store.scope.startsWith('project:') || store.scope.startsWith(WORKSPACE_PREFIX)) continue
      const path = store.scope.slice('project:'.length)
      if (path === '') continue
      // 0.61.1：别名型幽灵键 `project:<别名>`(值不是绝对路径)解析到别名指向的真实
      // 项目域，用那个真实路径参与 identity 分组，才会和真实域并到一起。
      let targetPath = canonicalWorkspacePath(path)
      if (!isAbsoluteWorkspacePath(targetPath)) {
        const byAlias = this.names.scopeOf(path)
        if (byAlias !== undefined && byAlias.startsWith('project:')) {
          targetPath = canonicalWorkspacePath(byAlias.slice('project:'.length))
        }
      }
      const canonicalTarget = `project:${targetPath}` as MemoryScope
      const identity = projectScopeIdentity(targetPath)
      const list = groups.get(identity)
      const entry = { scope: store.scope, store, records: store.records.size, canonicalTarget }
      if (list === undefined) groups.set(identity, [entry])
      else list.push(entry)
    }
    let merged = 0
    for (const list of groups.values()) {
      // 1) 写法已经规范(键 == 目标)的优先 2) 记录多的 3) 键名字典序(稳定,避免目标漂移)
      // 幽灵键 `project:rio-mem` 的 canonicalTarget 是真实绝对路径，永远排在真实域之后。
      list.sort((a, b) =>
        Number(b.scope === b.canonicalTarget) - Number(a.scope === a.canonicalTarget)
        || b.records - a.records
        || a.scope.localeCompare(b.scope))
      const finalTarget = list[0]!.canonicalTarget
      // 只有变体存在时(用 path 参数写进来的记忆,会话还没写过那个目录)也要**改名**:
      // 会话读的是规范键,不改名等于这份记忆永远看不见。改名后 records 一条不少。
      const sources = list.filter((entry) => entry.scope !== finalTarget)
      if (sources.length === 0) continue
      const targetStore = this.store.scope(finalTarget)
      for (const source of sources) {
        for (const record of [...source.store.records.values()]) {
          if (!targetStore.records.has(record.id)) {
            targetStore.insert({ ...record, scope: finalTarget })
            const vector = source.store.vectors.get(record.id)
            // 向量只有在维度与当前配置一致时才可信(换过模型/池化的边车已被 loadScope 校验过,
            // 这里再按维度兜一层);搬不动的留给回填/重启后重新嵌入。
            if (vector !== undefined && vector.length === this.cfg.vector.dims) {
              targetStore.setVector(record.id, vector)
            }
          }
          source.store.remove(record.id)
        }
        const alias = this.names.nameOf(source.scope)
        if (alias !== undefined) {
          this.names.release(source.scope)
          if (this.names.nameOf(finalTarget) === undefined) {
            try {
              this.names.claim(finalTarget, alias)
            } catch {
              // 名字已被别的 scope 占用 → 放弃别名(路径本身仍可引用)
            }
          }
        }
        // 0.61.1：把搬空的源域从内存清单里摘掉,否则面板目录仍显示一个 0 条的
        // 幽灵作用域(磁盘文件已由随后的 flush 删除)。
        this.store.dropScope(source.scope)
        merged += 1
      }
    }
    if (merged > 0) {
      this.store.flush()
      console.warn(`[dsh-memory-local] 已合并 ${merged} 个"同一目录不同写法"的项目作用域`)
    }
    return { merged }
  }

  /** Force a synchronous flush (dispose/HMR path). */
  flushSync(): void {
    // 审计 sink 属于注入半边：provider 退出时解绑并释放，避免面板继续读旧 store。
    try { this.injectAuditSink?.dispose?.() } catch { /* 审计清理失败不影响 provider */ }
    this.injectAuditSink = null
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer)
      this.maintenanceTimer = null
    }
    if (this.embedRetryTimer) {
      clearInterval(this.embedRetryTimer)
      this.embedRetryTimer = null
    }
    if (this.initialDrainTimer) {
      clearTimeout(this.initialDrainTimer)
      this.initialDrainTimer = null
    }
    if (this.embedServer) this.embedServer.stop()
    if (this.exitHook) {
      process.removeListener('exit', this.exitHook)
      this.exitHook = null
    }
    // 归档作用域在归档期间冻结：dispose 时也不做过期清理 / 容量淘汰。
    const frozen = (scope: string): boolean => this.isArchivedScope(scope)
    this.store.purgeExpired(undefined, frozen)
    this.store.enforceLimit(this.cfg.maxRecordsPerScope, undefined, frozen)
    this.store.close()
  }

  get pendingEmbedCount(): number {
    return this.store.allScopes().reduce((n, s) => n + s.embedPending.size, 0)
  }
}

function touch(record: MemoryRecord): MemoryRecord {
  record.lastAccessedAt = Date.now()
  record.accessCount += 1
  return record
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000
}

/** Port of an http(s) endpoint, or null when it cannot be parsed. */
function portOf(endpoint: string): number | null {
  try {
    const port = new URL(endpoint).port
    return port ? Number.parseInt(port, 10) : null
  } catch {
    return null
  }
}

/**
 * Measured score floor of genuine lexical hits; below this only single-char
 * coincidences live. Used to gate weak-only overlaps regardless of config.
 */
const REAL_HIT_FLOOR = 0.25

function memoryError(code: string, message: string): Error & { code: string } {
  const err = new Error(`[memory:${code}] ${message}`) as Error & { code: string }
  err.code = code
  return err
}

/**
 * 钩子设置归一化（配置 → HookSettings）。
 *
 * 默认**开启**：这是"规则能落地成代码"的核心能力，装上就该能用。关掉它需要用户
 * 显式把 config.hooks.enabled 或面板设置改成 false。
 */
export function resolveHookSettings(raw: unknown): HookSettings {
  const base: HookSettings = { ...DEFAULT_HOOK_SETTINGS }
  if (typeof raw === 'boolean') return { ...base, enabled: raw }
  if (raw === null || raw === undefined || typeof raw !== 'object') return base
  const value = raw as Record<string, unknown>
  if (typeof value.enabled === 'boolean') base.enabled = value.enabled
  if (typeof value.requireApproval === 'boolean') base.requireApproval = value.requireApproval
  if (typeof value.maxCodeChars === 'number' && Number.isFinite(value.maxCodeChars)) {
    base.maxCodeChars = Math.max(500, Math.min(200_000, Math.round(value.maxCodeChars)))
  }
  if (typeof value.timeoutMs === 'number' && Number.isFinite(value.timeoutMs)) {
    // 上限 5s：钩子是同步阻塞在写路径 / 注入路径上的，不能让它拖住整轮对话。
    base.timeoutMs = Math.max(20, Math.min(5_000, Math.round(value.timeoutMs)))
  }
  return base
}

/** 作用域用途统一成一行（与工具的 description 同款收敛口径）。 */
function normalizeScopeDescription(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
}

/** discoverScopes() 的最短间隔:清单要够新,但 projects/ 目录不该被读成热路径。 */
const DISCOVER_TTL_MS = 3000

export function createMemoryService(config: MemoryLocalConfig = {}): LocalMemoryService {
  return new LocalMemoryService(config)
}
