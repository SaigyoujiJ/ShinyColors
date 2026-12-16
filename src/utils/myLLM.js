/**
 * 自有 LLM 翻译层（机翻主力）。
 * 降级顺序：人工译文 → 自有 LLM（含本地缓存）→ 上游 ai 预生成 → 彩云兜底。
 *
 * - 配置只保存在本机 localStorage（键 sczh:llm），不会写进仓库或提交。
 * - 支持多个模型供应商，切换后保存当前选择；旧版「单份配置」会自动迁移。
 * - baseUrl 使用 OpenAI Chat Completions 兼容协议（OpenAI / DeepSeek / 通义 / 本地代理等）。
 * - apiKey 可以留空：此时请求发给你自己的后端代理，由后端持有密钥，更安全。
 * - 默认走 OpenAI 兼容协议，只发标准字段；各厂商的「关闭思考」开关按需选预设，按供应商保存。
 * - temperature 全局默认 0.2（旧默认 0.7 的配置会自动迁移一次，UI 仍可修改）。
 * - 支持按批注入名词表与说话人附加 prompt（见 ./llmPrompt）：
 *   每批只注入本批原文中出现的术语与人物，context 缺省时 prompt 与旧版完全一致。
 * - 整段台词按每批最多 15 行串行请求，逐批校验后按原顺序合并；
 *   失败的批单独重试 1 次，不重跑已成功的批。
 * - 分批进度通过事件总线发布，由剧情提取悬浮按钮订阅展示。
 */
import request from './request'
import retryOnce from './retry'
import { buildSystemPrompt } from './llmPrompt'

const STORE_KEY = 'sczh:llm'
const TAG = '[sczh][LLM]'
const REQUEST_TIMEOUT = 60 * 1000
const DEFAULT_TEMPERATURE = 0.2
/** 旧默认；仅当配置从未在 UI 中修改过时才迁移，避免覆盖用户显式设置 */
const LEGACY_TEMPERATURE = 0.7
/** 本地模型关闭思考模式后单批行数过多容易合并/漏行，默认按 15 行切批，可在配置面板调整 */
const BATCH_SIZE = 15
const MIN_BATCH_SIZE = 1
const MAX_BATCH_SIZE = 100
const BATCH_SIZE_PRESETS = [5, 10, 15, 20, 30, 50]
const normalizeBatchSize = (value) => {
  const n = Number(value)
  if (!Number.isInteger(n) || n < MIN_BATCH_SIZE || n > MAX_BATCH_SIZE) return BATCH_SIZE
  return n
}
/** 保留原有单批体积保护，按 UTF-8 字节计（单批行数调大时按每行 200B 等比放宽） */
const MAX_BATCH_BYTES = 3000
/** 失败批重试前的等待，规避自建代理 / LLM 服务的限流（429） */
const BATCH_RETRY_DELAY = 1200
// OpenAI 兼容接口只保证 model / temperature / messages 等标准字段；
// thinking 开关都是各厂商扩展，默认一律不发送，避免严格实现直接返回 400。
const DEFAULT_EXTRA_BODY = '{}'

/** 默认「OpenAI 兼容」；其余为按需关闭思考的厂商扩展形状 */
const THINK_OFF_PRESETS = [
  { label: 'OpenAI 兼容（仅标准字段，默认）', value: '{}' },
  { label: 'OpenAI 推理模型（reasoning_effort: none）', value: '{"reasoning_effort": "none"}' },
  { label: '通义 Qwen（enable_thinking）', value: '{"enable_thinking": false}' },
  { label: 'vLLM 嵌套（chat_template_kwargs）', value: '{"chat_template_kwargs": {"enable_thinking": false}}' },
  { label: 'DeepSeek / Anthropic（thinking）', value: '{"thinking": {"type": "disabled"}}' }
]

const SYSTEM_PROMPT = [
  '你是日译中游戏剧情翻译器。输入是一个 JSON 字符串数组，每个元素是一句完整的日语台词。',
  '输出必须是严格的 JSON 字符串数组，长度与输入完全一致，顺序一一对应。',
  '规则：只输出数组本身，不要解释、不要 Markdown 代码块、不要用任何文字包裹；',
  '每个元素可能包含换行符 \\n，译文中必须原样保留为 JSON 转义形式 \\n；',
  '不要合并或拆分元素，不要增删元素，不要改变元素顺序；',
  '台词中的人名、偶像名与游戏专有名词使用简体中文常用译名；',
  '全部使用简体中文，禁止繁体字、异体字和日文假名；',
  '原文句尾的「ー」用「～」表达，不要保留；',
  '保持原文语气，中文表达自然流畅。'
].join('\n')

const warn = (...args) => console.warn(TAG, ...args)

/**
 * 翻译进度事件总线。
 * phase: start（整段开始）| progress（批次进度）| end（整段结束）
 * status: running | retry | ok | error
 * 发布方不依赖任何 DOM；没有订阅者时事件自然丢弃。
 */
const progressListeners = new Set()

const onLLMProgress = (fn) => {
  if (typeof fn !== 'function') return () => {}
  progressListeners.add(fn)
  return () => progressListeners.delete(fn)
}

const emitLLMProgress = (detail) => {
  const payload = Object.assign({
    phase: 'progress', status: 'running', current: 0, total: 0, message: ''
  }, detail || {})
  progressListeners.forEach(fn => {
    try {
      fn(payload)
    } catch (e) {
      warn('进度回调异常：', e && e.message ? e.message : e)
    }
  })
}

const makeId = () => `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`

const defaultProvider = (patch) => Object.assign({
  id: makeId(),
  name: '默认供应商',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  extraBody: DEFAULT_EXTRA_BODY
}, patch || {})

const defaultStore = (patch) => Object.assign({
  enabled: true,
  // false = 自有 LLM 优先，失败后才用彩云兜底；true = 完全不用彩云
  skipCaiyun: false,
  temperature: DEFAULT_TEMPERATURE,
  batchSize: BATCH_SIZE,
  // temperatureTouched：用户是否在 UI 里显式改过；temperatureMigrated：旧默认是否已迁移
  temperatureTouched: false,
  temperatureMigrated: false,
  activeId: '',
  providers: []
}, patch || {})

/**
 * 旧版默认 0.7 会被写进 localStorage。只迁移「从未在 UI 改过、值恰好是旧默认」
 * 的配置，用户显式设置过的值（含显式设成 0.7）原样保留。
 */
const applyTemperatureMigration = (raw, store) => {
  const needMigrate = !raw.temperatureMigrated
  if (needMigrate && !raw.temperatureTouched && raw.temperature === LEGACY_TEMPERATURE) {
    store.temperature = DEFAULT_TEMPERATURE
  }
  store.temperatureMigrated = true
  if (needMigrate) writeStore(store)
  return store
}

/** 读取并规范化配置；兼容旧版单份配置（enabled/baseUrl/apiKey/model/skipCaiyun） */
const readStore = () => {
  let raw
  try {
    raw = JSON.parse(localStorage.getItem(STORE_KEY) || '{}')
  } catch (e) {
    raw = {}
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {}

  if (Array.isArray(raw.providers) && raw.providers.some(p => p && typeof p === 'object')) {
    let repaired = false
    const providers = raw.providers
      .filter(p => p && typeof p === 'object')
      .map(p => {
        if (!p.id) repaired = true
        return defaultProvider(p)
      })
    const store = defaultStore({
      enabled: raw.enabled !== false,
      skipCaiyun: !!raw.skipCaiyun,
      temperature: typeof raw.temperature === 'number' && isFinite(raw.temperature)
        ? raw.temperature : DEFAULT_TEMPERATURE,
      batchSize: normalizeBatchSize(raw.batchSize),
      activeId: raw.activeId || '',
      providers
    })
    if (!store.providers.some(p => p.id === store.activeId)) {
      store.activeId = store.providers[0].id
      repaired = true
    }
    // 修正结果必须写回：否则每次读取都会重新生成 id，切换与局部更新会失效
    if (repaired) writeStore(store)
    return applyTemperatureMigration(raw, store)
  }

  const legacy = defaultProvider({
    name: '默认供应商',
    baseUrl: raw.baseUrl || 'https://api.openai.com/v1',
    apiKey: raw.apiKey || '',
    model: raw.model || 'gpt-4o-mini'
  })
  const store = defaultStore({
    enabled: raw.enabled !== false,
    skipCaiyun: !!raw.skipCaiyun,
    activeId: legacy.id,
    providers: [legacy]
  })
  // 旧版单份配置立即落盘，保证供应商 id 稳定
  writeStore(store)
  return applyTemperatureMigration(raw, store)
}

const writeStore = (store) => {
  localStorage.setItem(STORE_KEY, JSON.stringify(store))
  return store
}

/** 校验「关闭思考」等额外请求参数 */
const parseExtraBody = (str) => {
  const text = String(str == null ? '' : str).trim()
  if (!text) return { obj: {}, error: '' }
  try {
    const obj = JSON.parse(text)
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return { obj: {}, error: '额外请求参数必须是 JSON 对象' }
    }
    return { obj, error: '' }
  } catch (e) {
    return { obj: {}, error: `额外请求参数 JSON 解析失败：${e && e.message ? e.message : e}` }
  }
}

const buildHeaders = (c) => {
  const headers = { 'Content-Type': 'application/json' }
  if (c.apiKey) headers.Authorization = `Bearer ${c.apiKey}`
  return headers
}

/** 额外参数先铺底，再用必需字段覆盖，避免误改 model / temperature / messages */
const buildRequestData = (c, lines, system) => {
  const extra = parseExtraBody(c.extraBody)
  if (extra.error) warn(extra.error, c.extraBody)
  return Object.assign({}, extra.obj, {
    model: c.model,
    temperature: c.temperature,
    messages: [
      { role: 'system', content: typeof system === 'string' && system ? system : SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(lines) }
    ]
  })
}

/** context 允许缺省 / 长度不符 / 元素为 null，统一收敛成安全形状 */
const normalizeContext = (context) => {
  const c = context && typeof context === 'object' ? context : {}
  return {
    terms: Array.isArray(c.terms) ? c.terms : [],
    registry: Array.isArray(c.registry) ? c.registry : [],
    speakers: Array.isArray(c.speakers) ? c.speakers : []
  }
}

/** 返回当前生效的扁平配置，保持 translation.js 的调用契约不变 */
const readConfig = () => {
  const store = readStore()
  const p = store.providers.find(item => item.id === store.activeId) || store.providers[0] || defaultProvider()
  return {
    enabled: store.enabled,
    skipCaiyun: store.skipCaiyun,
    temperature: store.temperature,
    batchSize: store.batchSize,
    activeId: store.activeId,
    providerId: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    model: p.model,
    extraBody: p.extraBody
  }
}

/** 兼容旧调用：把 patch 拆到当前供应商与全局设置 */
const saveConfig = (patch = {}) => {
  const store = readStore()
  const c = readConfig()
  const providerPatch = {}
  const keys = ['name', 'baseUrl', 'apiKey', 'model', 'extraBody']
  keys.forEach(key => {
    if (Object.prototype.hasOwnProperty.call(patch, key)) providerPatch[key] = patch[key]
  })
  if (Object.keys(providerPatch).length) {
    const idx = store.providers.findIndex(p => p.id === c.providerId)
    if (idx > -1) store.providers[idx] = Object.assign({}, store.providers[idx], providerPatch)
  }
  ;['enabled', 'skipCaiyun', 'temperature'].forEach(key => {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      store[key] = patch[key]
      if (key === 'temperature') store.temperatureTouched = true
    }
  })
  if (Object.prototype.hasOwnProperty.call(patch, 'batchSize')) {
    const n = Number(patch.batchSize)
    if (Number.isInteger(n) && n >= MIN_BATCH_SIZE && n <= MAX_BATCH_SIZE) {
      store.batchSize = n
    }
  }
  writeStore(store)
  return readConfig()
}

const listProviders = () => readStore().providers.map(p => ({
  id: p.id, name: p.name, baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model, extraBody: p.extraBody
}))

const getActiveId = () => readStore().activeId

/** 切换并持久化当前选择 */
const switchProvider = (id) => {
  const store = readStore()
  if (!store.providers.some(p => p.id === id)) return false
  store.activeId = id
  writeStore(store)
  return true
}

const upsertProvider = (provider) => {
  const store = readStore()
  const idx = provider && provider.id
    ? store.providers.findIndex(p => p.id === provider.id) : -1
  if (idx > -1) {
    // 局部更新：只合并传入的字段，不能用默认值覆盖已保存的 BaseURL / Key / 模型
    store.providers[idx] = Object.assign({}, store.providers[idx], provider)
    writeStore(store)
    return store.providers[idx]
  }
  const item = defaultProvider(provider)
  store.providers.push(item)
  if (!store.providers.some(p => p.id === store.activeId)) store.activeId = item.id
  writeStore(store)
  return item
}

const removeProvider = (id) => {
  const store = readStore()
  if (store.providers.length <= 1) return false
  const next = store.providers.filter(p => p.id !== id)
  if (next.length === store.providers.length) return false
  store.providers = next
  if (store.activeId === id) store.activeId = next[0].id
  writeStore(store)
  return true
}

const setGlobal = (patch) => {
  const store = readStore()
  ;['enabled', 'skipCaiyun'].forEach(key => {
    if (typeof patch[key] === 'boolean') store[key] = patch[key]
  })
  if (typeof patch.temperature === 'number' && isFinite(patch.temperature)) {
    store.temperature = patch.temperature
    store.temperatureTouched = true
  }
  if (typeof patch.batchSize === 'number' && Number.isInteger(patch.batchSize) &&
    patch.batchSize >= MIN_BATCH_SIZE && patch.batchSize <= MAX_BATCH_SIZE) {
    store.batchSize = patch.batchSize
  }
  writeStore(store)
  return store
}

/** 由菜单触发的快速配置：编辑当前供应商 + 全局开关 */
const setupLLMConfig = () => {
  const c = readConfig()
  const name = prompt('供应商名称', c.name)
  if (name === null) return false
  const baseUrl = prompt('LLM BaseURL（OpenAI 兼容，末尾不要带斜杠）', c.baseUrl)
  if (baseUrl === null) return false
  const apiKey = prompt('API Key（留空 = 由你的后端代理持有密钥）', c.apiKey)
  if (apiKey === null) return false
  const model = prompt('模型名', c.model)
  if (model === null) return false
  const extraBody = prompt('接口额外参数（JSON，{} = 仅 OpenAI 标准字段）', c.extraBody || DEFAULT_EXTRA_BODY)
  if (extraBody === null) return false
  const parsed = parseExtraBody(extraBody)
  if (parsed.error) {
    alert(parsed.error)
    return false
  }
  const skip = confirm(
    '是否完全禁用彩云小译？\n\n' +
    '【确定】禁用彩云 → 机翻只走自有大模型\n' +
    '【取消】保留彩云 → 自有大模型优先，失败后才用彩云兜底'
  )
  saveConfig({
    enabled: true,
    name: name.trim() || '未命名',
    baseUrl: baseUrl.trim().replace(/\/$/, ''),
    apiKey: apiKey.trim(),
    model: model.trim(),
    extraBody: extraBody.trim(),
    skipCaiyun: skip
  })
  alert('配置已保存到本机。\n请确认游戏地址带有 #auto=on，否则任何机翻层都不会触发。')
  return true
}

/** 兼容 message.content 为字符串或分片数组的部分 OpenAI 兼容实现 */
const pickContent = (res) => {
  const msg = res && res.choices && res.choices[0] && res.choices[0].message
  if (!msg) return ''
  const content = msg.content
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content.map(part => (part && (part.text || part.content)) || '').join('').trim()
  }
  return ''
}

/** 只把字符串字面量内部的裸控制字符转义，保留数组元素之间的合法空白 */
const escapeControlInStrings = (str) => {
  let out = ''
  let inString = false
  let escaped = false
  for (const ch of str) {
    if (!inString) {
      if (ch === '"') inString = true
      out += ch
      continue
    }
    if (escaped) { out += ch; escaped = false; continue }
    if (ch === '\\') { out += ch; escaped = true; continue }
    if (ch === '"') { inString = false; out += ch; continue }
    if (ch === '\n') { out += '\\n'; continue }
    if (ch === '\r') { out += '\\r'; continue }
    if (ch === '\t') { out += '\\t'; continue }
    out += ch
  }
  return out
}

const tryParse = (str) => {
  try {
    return JSON.parse(str)
  } catch (e) {
    return null
  }
}

/** 提取模型输出中的 JSON 数组，容忍代码块、前后说明文字、裸换行 */
const parseArray = (text) => {
  let str = String(text).trim()
  str = str.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  let arr = tryParse(str)
  if (Array.isArray(arr)) return arr
  const start = str.indexOf('[')
  const end = str.lastIndexOf(']')
  if (start > -1 && end > start) {
    str = str.slice(start, end + 1)
    arr = tryParse(str)
    if (Array.isArray(arr)) return arr
    // 模型常把「保留换行」理解成输出真实换行，使 JSON 不合法；转义后重试
    arr = tryParse(escapeControlInStrings(str))
    if (Array.isArray(arr)) return arr
  }
  return null
}

/** 自建代理挂起时避免 Promise 永不 settle */
const withTimeout = (promise, ms, label) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms)
  promise.then(
    value => { clearTimeout(timer); resolve(value) },
    err => { clearTimeout(timer); reject(err) }
  )
})

const sendChat = (c, lines, system) => withTimeout(request(`${c.baseUrl}/chat/completions`, {
  method: 'POST',
  headers: buildHeaders(c),
  data: JSON.stringify(buildRequestData(c, lines, system))
}), REQUEST_TIMEOUT, 'chat/completions')

/** 空串、纯空白、纯换行都视为空行：不送模型，原位保留，避免模型漏行或触发「译文为空」误判 */
const isBlankLine = (line) => !String(line == null ? '' : line).trim()

/**
 * 自有 LLM 的整段结果能否写回。
 * 空白或仅换行的原文不要求译文非空；其余每一句必须有去空白后非空的译文。
 * 与 translation.js 里彩云用的 isFull 不同：isFull 会把这种原文空行整段判失败。
 */
const acceptsLlmResult = (list, source) => {
  if (!Array.isArray(list) || !Array.isArray(source) || list.length !== source.length) return false
  return source.every((src, i) => {
    if (isBlankLine(src)) return true
    const text = list[i]
    return !!(text && String(text).trim())
  })
}

const byteSize = (line) => {
  const text = String(line == null ? '' : line)
  try {
    return new Blob([text]).size
  } catch (e) {
    return text.length * 3
  }
}

/**
 * 以「句」为单位切批，每批最多 BATCH_SIZE 行，最后不足一批按实际行数处理。
 * - 绝不按 \n 拆分元素：元素内部的换行只是台词内容，仍属于同一句。
 * - 空行同样占批次行号（保证行边界与原文一致），但不进入发送列表，合并时按原始下标回填。
 * - 单批字节数超过 MAX_BATCH_BYTES 时提前收批，保留原有的单批体积保护。
 */
const makeBatches = (lines, maxLines = BATCH_SIZE, maxBytes = MAX_BATCH_BYTES) => {
  const batches = []
  let current = []
  let bytes = 0
  const flush = () => {
    if (!current.length) return
    batches.push({
      no: batches.length + 1,
      start: current[0].index,
      end: current[current.length - 1].index + 1,
      size: current.length,
      items: current.filter(entry => !isBlankLine(entry.line))
    })
    current = []
    bytes = 0
  }
  lines.forEach((line, index) => {
    const size = byteSize(line)
    if (current.length && (current.length >= maxLines || bytes + size > maxBytes)) flush()
    current.push({ index, line })
    bytes += size
  })
  flush()
  return batches
}

/** 统一的批次上下文，保证任何失败都能定位到具体批号与原文行范围 */
const batchLabel = (batch, total) => {
  const skipped = batch.size - batch.items.length
  return `第 ${batch.no}/${total} 批（原文第 ${batch.start + 1}-${batch.end} 行，共 ${batch.size} 行，发送 ${batch.items.length} 行${skipped ? `，跳过 ${skipped} 个空行` : ''}）`
}

const failBatch = (batch, total, reason, output) => {
  warn(`${batchLabel(batch, total)} 失败：${reason}${output ? `；输出片段：${output}` : ''}`)
  return { ok: false, reason }
}

/**
 * 单批请求 + 严格校验：返回等长译文数组或明确的失败原因。
 * 不自动补齐、截断或重排，长度不符一律失败，避免内容丢失与顺序错乱。
 * 元素内部的换行由 parseArray / escapeControlInStrings 还原，不参与行数统计。
 */
const callLLMBatch = async (c, lines, batch, total, system) => {
  let res
  try {
    res = await sendChat(c, lines, system)
  } catch (e) {
    return failBatch(batch, total, `请求失败：${e && e.message ? e.message : e}`)
  }
  const text = pickContent(res)
  if (!text) {
    return failBatch(batch, total, '响应缺少 message.content', String(JSON.stringify(res) || '').slice(0, 300))
  }
  const arr = parseArray(text)
  if (!Array.isArray(arr)) {
    return failBatch(batch, total, '输出不是合法 JSON 数组', text.slice(0, 300))
  }
  if (arr.length !== lines.length) {
    return failBatch(batch, total,
      `数组长度不符：期望 ${lines.length}，实际 ${arr.length}（不补齐、不截断，元素内换行不参与行数统计）`,
      text.slice(0, 300))
  }
  const result = arr.map(v => typeof v === 'string' ? v : '')
  const emptyCount = result.filter(v => !v.trim()).length
  if (emptyCount) {
    return failBatch(batch, total, `${emptyCount} 条译文为空`, text.slice(0, 300))
  }
  return { ok: true, list: result }
}

/**
 * 翻译整段台词：分批串行请求，逐批校验，按原始下标合并为完整译文。
 * 失败的批由 retryOnce 单独重试 1 次，已成功的批不重跑。
 * @param {string[]} lines 逐句日文原文（元素内部可含换行）
 * @param {object} [context] 可选的 prompt 上下文：{ terms, registry, speakers }
 *   speakers 与 lines 等长，元素为说话人原文名（可为空 / 缺失）。
 *   每批只用本批的 lines 与 speakers 生成附加 prompt，不做全量注入。
 * @returns {Promise<string[]>} 与输入等长、顺序一致的译文数组；任一批异常返回 []（控制台含批次级错误）
 */
const callLLM = async (lines, context = {}) => {
  const c = readConfig()
  if (!c.enabled || !c.baseUrl) {
    warn('未启用或缺少 baseUrl，跳过')
    return []
  }
  if (!Array.isArray(lines)) {
    warn('输入必须是字符串数组，实际类型：', typeof lines)
    return []
  }
  if (!lines.length) return []

  const source = lines.map(line => (typeof line === 'string' ? line : String(line == null ? '' : line)))
  const ctx = normalizeContext(context)
  const batchSize = normalizeBatchSize(c.batchSize)
  const batchBytes = Math.max(MAX_BATCH_BYTES, batchSize * 200)
  const batches = makeBatches(source, batchSize, batchBytes)
  const total = batches.length
  // 先用原文铺底：空行原样保留，任何漏填的下标都会在末尾完整性自检中被发现
  const result = source.slice()
  emitLLMProgress({ phase: 'start', current: 0, total, message: `自有大模型翻译开始，共 ${total} 批` })

  for (const batch of batches) {
    // 整批都是空行：无需请求，原文已铺底，进度照常推进
    if (!batch.items.length) {
      emitLLMProgress({ current: batch.no, total, message: `第 ${batch.no}/${total} 批为空行，已跳过` })
      continue
    }
    const sent = batch.items.map(item => item.line)
    // 只取本批的说话人；索引越界 / null / 空串一律按「无说话人」处理
    const batchSpeakers = batch.items.map(item => ctx.speakers[item.index] || '')
    const system = buildSystemPrompt({
      base: SYSTEM_PROMPT,
      terms: ctx.terms,
      registry: ctx.registry,
      lines: sent,
      speakers: batchSpeakers
    })
    let attempt = 0
    // 只重试当前批：整段重跑会重复请求已成功的批，也会放大限流风险
    const outcome = await retryOnce(
      () => {
        attempt++
        emitLLMProgress({
          status: attempt > 1 ? 'retry' : 'running',
          current: batch.no - 1,
          total,
          message: attempt > 1
            ? `第 ${batch.no}/${total} 批重试中`
            : `正在翻译第 ${batch.no}/${total} 批（${sent.length} 行）`
        })
        return callLLMBatch(c, sent, batch, total, system)
      },
      r => !!(r && r.ok),
      `自有大模型 ${batchLabel(batch, total)}`,
      BATCH_RETRY_DELAY
    )
    if (!outcome || !outcome.ok) {
      const reason = (outcome && outcome.reason) || '重试后仍失败'
      warn(`翻译中止：${batchLabel(batch, total)}，此前已处理 ${batch.no - 1} 批；不返回部分译文，避免内容缺失或错行。原因：${reason}`)
      emitLLMProgress({ phase: 'end', status: 'error', current: batch.no - 1, total, message: `第 ${batch.no}/${total} 批失败：${reason}` })
      return []
    }
    batch.items.forEach((item, i) => { result[item.index] = outcome.list[i] })
    emitLLMProgress({ current: batch.no, total, message: `已完成 ${batch.no}/${total} 批` })
  }

  if (result.length !== source.length || result.some(v => typeof v !== 'string')) {
    const reason = `合并结果异常：期望 ${source.length} 行，实际 ${result.length} 行`
    warn(reason, result)
    emitLLMProgress({ phase: 'end', status: 'error', current: total, total, message: reason })
    return []
  }
  const emptyIdx = []
  result.forEach((v, i) => {
    if (!isBlankLine(source[i]) && !v.trim()) emptyIdx.push(i + 1)
  })
  if (emptyIdx.length) {
    const reason = `合并后仍有 ${emptyIdx.length} 条译文为空（原文第 ${emptyIdx.slice(0, 10).join(', ')} 行）`
    warn(reason)
    emitLLMProgress({ phase: 'end', status: 'error', current: total, total, message: reason })
    return []
  }
  // 不在这里发成功 end。外层还要决定是否写回，
  // 提前报成功会让剧情按钮停在「完成」，随后的失败 end 被丢掉。
  return result
}

const TEST_LINES = ['こんにちは。', 'ありがとう。']

/** 根据底层错误给出可操作建议 */
const classifyHint = (msg) => {
  if (/^HTTP (401|403)\b/.test(msg)) return '检查 API Key 是否正确、是否过期，或该供应商是否需要走后端代理'
  if (/^HTTP 400\b/.test(msg)) return '请求体被拒绝：可能是关闭思考参数不被支持，或该模型不接受 temperature；尝试切换预设'
  if (/^HTTP 404\b/.test(msg)) return '检查 BaseURL 是否以 /v1 结尾、路径与模型名是否正确'
  if (/^HTTP 429\b/.test(msg)) return '已触发限流：稍后重试，或改用非推理模型降低耗时'
  if (/^HTTP 5\d\d\b/.test(msg)) return '供应商服务端错误：稍后重试'
  if (/超时|timeout/i.test(msg)) return '请求超时：检查代理可达性，或确认模型是否仍在进行深度思考'
  if (/JSON 解析失败/.test(msg)) return '供应商返回的不是合法 JSON：检查 BaseURL 是否指向了网页或错误页'
  if (/网络错误|GM_xmlhttpRequest 不可用/.test(msg)) return '检查网络、代理地址，以及脚本管理器的跨域授权（@connect *）'
  return '查看控制台完整错误与 Network 面板中的请求/响应'
}

/**
 * 用当前供应商发起一次真实测试请求。
 * @returns {Promise<{ok:boolean,title:string,detail:string,hint:string,provider:string,model:string,baseUrl:string,elapsed:number}>}
 */
const testConfig = async () => {
  const c = readConfig()
  const started = Date.now()
  const base = { provider: c.name, model: c.model, baseUrl: c.baseUrl }
  const fail = (title, detail, hint = '') => {
    const out = Object.assign({ ok: false, title, detail, hint }, base, { elapsed: Date.now() - started })
    warn(`测试失败：${title} — ${detail}${hint ? ' | 建议：' + hint : ''}`)
    return out
  }

  if (!c.enabled) return fail('自有 LLM 未启用', '当前配置已禁用自有大模型翻译层', '在设置中勾选「启用自有 LLM」')
  if (!c.baseUrl) return fail('缺少 BaseURL', '当前供应商未填写接口地址', '在「编辑当前」中填写 OpenAI 兼容地址，例如 https://api.openai.com/v1')
  if (!c.model) return fail('缺少模型名', '当前供应商未填写模型名', '在「编辑当前」中填写模型名')
  const extra = parseExtraBody(c.extraBody)
  if (extra.error) return fail('关闭思考参数不是合法 JSON', extra.error, '修正额外请求参数，或选择「不发送」预设')

  let res
  try {
    res = await sendChat(c, TEST_LINES)
  } catch (e) {
    const msg = e && e.message ? e.message : String(e)
    return fail('请求失败', msg, classifyHint(msg))
  }

  const choice = res && res.choices && res.choices[0]
  const finish = (choice && choice.finish_reason) || '未知'
  const usage = res && res.usage
  const details = usage && usage.completion_tokens_details
  const reasoningTokens = (details && details.reasoning_tokens) || (usage && usage.reasoning_tokens) || 0

  const text = pickContent(res)
  if (!text) {
    const hint = finish === 'length'
      ? '输出预算被推理 token 占满：关闭思考模式或改用非推理模型'
      : '检查模型名、密钥，以及关闭思考参数是否被该服务接受'
    return fail('响应缺少 message.content',
      `finish_reason=${finish}；响应片段：${String(JSON.stringify(res) || '').slice(0, 300)}`, hint)
  }
  const arr = parseArray(text)
  if (!Array.isArray(arr)) {
    return fail('输出不是合法 JSON 数组', `实际输出：${text.slice(0, 300)}`,
      '模型未遵守「只输出数组」：建议关闭思考模式、改用指令遵循更好的非推理模型')
  }
  if (arr.length !== TEST_LINES.length) {
    return fail('数组长度不符', `期望 ${TEST_LINES.length}，实际 ${arr.length}；实际输出：${text.slice(0, 300)}`,
      '模型合并/拆分了元素，建议关闭思考模式或更换模型')
  }

  const sample = arr.map(v => typeof v === 'string' ? v : String(v)).join(' / ')
  const thinkNote = reasoningTokens > 0
    ? `检测到 reasoning_tokens=${reasoningTokens}，思考模式可能仍开启`
    : '未检测到推理 token（思考模式应已关闭）'
  const hint = reasoningTokens > 0 ? '建议切换关闭思考预设，或改用非推理模型' : ''
  const out = {
    ok: true,
    title: '配置可用',
    detail: `供应商「${c.name}」· 模型 ${c.model} · 耗时 ${Date.now() - started}ms\n测试译文：${sample}\n${thinkNote}`,
    hint,
    provider: c.name,
    model: c.model,
    baseUrl: c.baseUrl,
    elapsed: Date.now() - started
  }
  console.info(TAG, '测试通过：', out.detail)
  return out
}

export {
  readConfig, saveConfig, setupLLMConfig, callLLM, testConfig,
  listProviders, getActiveId, switchProvider, upsertProvider, removeProvider, setGlobal,
  parseExtraBody, THINK_OFF_PRESETS, DEFAULT_TEMPERATURE, DEFAULT_EXTRA_BODY,
  BATCH_SIZE, MIN_BATCH_SIZE, MAX_BATCH_SIZE, BATCH_SIZE_PRESETS, normalizeBatchSize,
  MAX_BATCH_BYTES, BATCH_RETRY_DELAY, onLLMProgress, emitLLMProgress,
  acceptsLlmResult, SYSTEM_PROMPT
}
export default callLLM
