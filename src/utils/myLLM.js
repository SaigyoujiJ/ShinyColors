/**
 * 自有 LLM 兜底翻译层。
 *
 * - 配置只保存在本机 localStorage（键 sczh:llm），不会写进仓库或提交。
 * - baseUrl 使用 OpenAI Chat Completions 兼容协议（OpenAI / DeepSeek / 通义 / 本地 Ollama 代理等）。
 * - apiKey 可以留空：此时请求发给你自己的后端代理，由后端持有密钥，更安全。
 * - 每次调用必须返回与输入等长、顺序一一对应的数组，否则整批视为失败并放弃兜底。
 * - 数组的每个元素是一句完整台词（可能含换行），不是被拆开的行。
 */
import request from './request'

const STORE_KEY = 'sczh:llm'
const TAG = '[sczh][LLM]'
const REQUEST_TIMEOUT = 60 * 1000

const DEFAULTS = {
  enabled: true,
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  // false = 保留彩云作为第三层，自有 LLM 作为第四层；true = 跳过彩云，自有 LLM 直接当第三层
  skipCaiyun: false
}

const readConfig = () => {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}')
    return Object.assign({}, DEFAULTS, saved && typeof saved === 'object' ? saved : {})
  } catch (e) {
    return Object.assign({}, DEFAULTS)
  }
}

const saveConfig = (patch) => {
  const next = Object.assign(readConfig(), patch)
  localStorage.setItem(STORE_KEY, JSON.stringify(next))
  return next
}

/** 由 Violentmonkey 菜单触发，在本机填写配置 */
const setupLLMConfig = () => {
  const c = readConfig()
  const baseUrl = prompt('LLM BaseURL（OpenAI 兼容，末尾不要带斜杠）', c.baseUrl)
  if (baseUrl === null) return
  const apiKey = prompt('API Key（留空 = 由你的后端代理持有密钥）', c.apiKey)
  if (apiKey === null) return
  const model = prompt('模型名', c.model)
  if (model === null) return
  const skip = confirm(
    '是否跳过彩云机翻，直接使用自有 LLM？\n\n' +
    '【确定】跳过彩云 → 自有 LLM 成为第三层\n' +
    '【取消】保留彩云 → 彩云失败后自有 LLM 才作为第四层兜底'
  )
  saveConfig({
    enabled: true,
    baseUrl: baseUrl.trim().replace(/\/$/, ''),
    apiKey: apiKey.trim(),
    model: model.trim(),
    skipCaiyun: skip
  })
  alert('配置已保存到本机。\n请确认游戏地址带有 #auto=on，否则任何机翻层都不会触发。')
}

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
  const headers = { 'Content-Type': 'application/json' }
  if (c.apiKey) headers.Authorization = `Bearer ${c.apiKey}`

  let res
  try {
    res = await withTimeout(request(`${c.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      data: JSON.stringify({
        model: c.model,
        temperature: 0.3,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify(lines) }
        ]
      })
    }), REQUEST_TIMEOUT, 'chat/completions')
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

export { readConfig, saveConfig, setupLLMConfig, callLLM }
export default callLLM
