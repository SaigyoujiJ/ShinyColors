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
