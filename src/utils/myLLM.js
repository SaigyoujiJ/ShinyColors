/**
 * 自有 LLM 兜底翻译层。
 *
 * - 配置只保存在本机 localStorage（键 sczh:llm），不会写进仓库或提交。
 * - 支持多个模型供应商，切换后保存当前选择；旧版「单份配置」会自动迁移。
 * - baseUrl 使用 OpenAI Chat Completions 兼容协议（OpenAI / DeepSeek / 通义 / 本地代理等）。
 * - apiKey 可以留空：此时请求发给你自己的后端代理，由后端持有密钥，更安全。
 * - 默认走 OpenAI 兼容协议，只发标准字段；各厂商的「关闭思考」开关按需选预设，按供应商保存。
 * - temperature 全局默认 0.7。
 * - 每次调用必须返回与输入等长、顺序一一对应的数组，否则整批视为失败并放弃兜底。
 */
import request from './request'

const STORE_KEY = 'sczh:llm'
const TAG = '[sczh][LLM]'
const REQUEST_TIMEOUT = 60 * 1000
const DEFAULT_TEMPERATURE = 0.7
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
  '保持原文语气，中文表达自然流畅。'
].join('\n')

const warn = (...args) => console.warn(TAG, ...args)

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
  // false = 保留彩云作为第三层；true = 跳过彩云，自有 LLM 直接当第三层
  skipCaiyun: false,
  temperature: DEFAULT_TEMPERATURE,
  activeId: '',
  providers: []
}, patch || {})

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
      activeId: raw.activeId || '',
      providers
    })
    if (!store.providers.some(p => p.id === store.activeId)) {
      store.activeId = store.providers[0].id
      repaired = true
    }
    // 修正结果必须写回：否则每次读取都会重新生成 id，切换与局部更新会失效
    if (repaired) writeStore(store)
    return store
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
  return store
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
const buildRequestData = (c, lines) => {
  const extra = parseExtraBody(c.extraBody)
  if (extra.error) warn(extra.error, c.extraBody)
  return Object.assign({}, extra.obj, {
    model: c.model,
    temperature: c.temperature,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(lines) }
    ]
  })
}

/** 返回当前生效的扁平配置，保持 translation.js 的调用契约不变 */
const readConfig = () => {
  const store = readStore()
  const p = store.providers.find(item => item.id === store.activeId) || store.providers[0] || defaultProvider()
  return {
    enabled: store.enabled,
    skipCaiyun: store.skipCaiyun,
    temperature: store.temperature,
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
    if (Object.prototype.hasOwnProperty.call(patch, key)) store[key] = patch[key]
  })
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
    '是否跳过彩云机翻，直接使用自有 LLM？\n\n' +
    '【确定】跳过彩云 → 自有 LLM 成为第三层\n' +
    '【取消】保留彩云 → 彩云失败后自有 LLM 才作为第四层兜底'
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

const sendChat = (c, lines) => withTimeout(request(`${c.baseUrl}/chat/completions`, {
  method: 'POST',
  headers: buildHeaders(c),
  data: JSON.stringify(buildRequestData(c, lines))
}), REQUEST_TIMEOUT, 'chat/completions')

/**
 * 翻译一批句子。
 * @param {string[]} lines 逐句日文原文（元素内部可含换行）
 * @returns {Promise<string[]>} 等长译文数组；任何异常或格式不符返回 [] 并给出原因
 */
const callLLM = async (lines) => {
  const c = readConfig()
  if (!c.enabled || !c.baseUrl) {
    warn('未启用或缺少 baseUrl，跳过')
    return []
  }
  if (!lines.length) return []

  let res
  try {
    res = await sendChat(c, lines)
  } catch (e) {
    warn('请求失败：', e && e.message ? e.message : e)
    return []
  }

  const text = pickContent(res)
  if (!text) {
    warn('响应缺少 message.content：', String(JSON.stringify(res) || '').slice(0, 300))
    return []
  }
  const arr = parseArray(text)
  if (!Array.isArray(arr)) {
    warn('输出不是合法 JSON 数组：', text.slice(0, 300))
    return []
  }
  if (arr.length !== lines.length) {
    warn(`数组长度不符：期望 ${lines.length}，实际 ${arr.length}；输出`, text.slice(0, 300))
    return []
  }
  const result = arr.map(v => typeof v === 'string' ? v : '')
  const emptyCount = result.filter(v => !v.trim()).length
  if (emptyCount) {
    warn(`${emptyCount} 条译文为空：`, text.slice(0, 300))
    return []
  }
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

  if (!c.enabled) return fail('自有 LLM 未启用', '当前配置已禁用自有 LLM 兜底层', '在设置中勾选「启用自有 LLM」')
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
  parseExtraBody, THINK_OFF_PRESETS, DEFAULT_TEMPERATURE, DEFAULT_EXTRA_BODY
}
export default callLLM
