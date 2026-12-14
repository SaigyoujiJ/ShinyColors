/**
 * AI 译文源（ai_host）的默认值与纯函数校验。
 *
 * 单独成模块，避免 config.js 的构建期/浏览器副作用污染单测。
 */
export const DEFAULT_AI_HOST = 'https://ai.imassc.page'

export const isHttpHost = (value) => /^https?:\/\//.test(String(value || '').trim())

/**
 * 校验并规范化 ai_host：留空恢复默认；非空必须是 http(s):// 开头且不含空白。
 */
export const normalizeAiHost = (raw, fallback = DEFAULT_AI_HOST) => {
  const trimmed = String(raw == null ? '' : raw).trim()
  if (!trimmed) return { ok: true, value: fallback }
  const value = trimmed.replace(/\/+$/, '')
  if (!isHttpHost(value)) return { ok: false, error: 'AI 译文源必须以 http:// 或 https:// 开头' }
  if (/\s/.test(value)) return { ok: false, error: 'AI 译文源不能包含空白字符' }
  return { ok: true, value }
}

/**
 * 极轻量的订阅机制。
 *
 * 存在的意义是断开 config → llmPanel → store/story → fetch → config 这个环：
 * 面板只通知「ai_host 变了」，由真正的使用者（store/story.js）自己注册回调
 * 去清缓存，面板不需要 import 任何 store 模块。
 */
const aiHostListeners = new Set()

export const onAiHostChange = (fn) => {
  if (typeof fn === 'function') aiHostListeners.add(fn)
  return () => aiHostListeners.delete(fn)
}

export const notifyAiHostChange = (nextHost) => {
  aiHostListeners.forEach((fn) => {
    try {
      fn(nextHost)
    } catch (e) {}
  })
}
