import { cloudRequest, cloudConfig } from './cloud'

// Keep each source line bound to the same speaker even after filtering cache hits.
const failureLabel = err => {
  if (err.status === 502 && err.data?.error === 'model_output') return '模型输出格式异常'
  return ({ 401: '设备未授权', 403: '设备只读', 409: '其他翻译进行中', 429: '已达调用上限',
    502: '模型请求失败', 503: '服务暂停或不可用' })[err.status] || '请求失败'
}

/** 过滤空值后按出现次数降序去重拼接；同频保持首次出现顺序 */
export const summarizeCloudModels = (models) => {
  if (!Array.isArray(models)) return ''
  const order = []
  const counts = new Map()
  for (const raw of models) {
    if (typeof raw !== 'string') continue
    const name = raw.trim()
    if (!name) continue
    if (!counts.has(name)) {
      counts.set(name, 0)
      order.push(name)
    }
    counts.set(name, counts.get(name) + 1)
  }
  if (!order.length) return ''
  return order
    .map((name, index) => ({ name, index, count: counts.get(name) }))
    .sort((a, b) => b.count - a.count || a.index - b.index)
    .map(x => x.name)
    .join(' + ')
}

/**
 * 云端译文提示文案，带上实际参与翻译的模型名。
 * remaining 支持数组或数字：数组按长度计，数字按自身计。
 */
export const formatCloudHint = ({ models = [], usedLocal = false, localModel = '', remaining = 0, issue = '' } = {}) => {
  const modelText = summarizeCloudModels(models)
  const pending = Array.isArray(remaining) ? remaining.length : (Number(remaining) || 0)
  const localTag = localModel ? `本地 LLM（${localModel}）` : '本地 LLM'
  if (pending > 0) {
    const head = modelText ? `云端部分命中（${modelText}）` : '云端部分命中'
    return `${head}：${pending} 句保留原文${issue ? '（' + issue + '）' : ''}`
  }
  if (usedLocal) {
    return modelText ? `私人云端（${modelText}）与${localTag}补译` : `云端与${localTag}补译`
  }
  return modelText ? `私人云端译文（${modelText}）` : '私人云端译文'
}

export const translateCloud = async (storyId, rows, cfg, progress, onIssue = () => {}) => {
  const out = rows.map(row => row.text.trim() ? null : row.text)
  // 与 out 等长：记录每行实际命中的模型名，未命中保持 null
  const rowModels = rows.map(() => null)
  const batches = []
  // 整话完成度追踪：只有「零缺失 + 真的动过服务端状态」才需要回报 /v1/complete
  let skippedByLimit = false
  let didTranslate = false
  let sawIncomplete = false
  let batch = [], size = 0, bytes = 0, textBytes = 0
  const encoder = new TextEncoder()
  rows.forEach((row, i) => {
    if (!row.text.trim()) return
    const n = encoder.encode(JSON.stringify(row)).length
    const lineBytes = encoder.encode(row.text).length
    if (row.text.length > 1500 || row.name.length > 100 || row.id.length > 100 || n > 30000) {
      skippedByLimit = true
      onIssue('台词超出接口限制')
      return
    }
    if (batch.length && (batch.length >= 15 || textBytes + lineBytes > 3000 || size + row.text.length > 6000 || bytes + n > 30000)) {
      batches.push(batch); batch = []; size = bytes = textBytes = 0
    }
    batch.push(i); size += row.text.length; bytes += n; textBytes += lineBytes
  })
  if (batch.length) batches.push(batch)
  let canSpend = cfg.allowTranslate
  let consecutiveFailures = 0
  for (const [index, ids] of batches.entries()) {
    if (!cloudConfig().enabled) break
    const body = { storyId, lines: ids.map(i => rows[i]), batch: index + 1, batches: batches.length }
    const request = async path => {
      progress(index + 1, batches.length, path === '/v1/lookup' ? '查询云端缓存' : '云端翻译')
      const { translations, models, storyComplete } = await cloudRequest(path, body)
      if (storyComplete !== true) sawIncomplete = true
      if (!Array.isArray(translations) || translations.length !== ids.length || !translations.every(t => (path === '/v1/lookup' && t === null) || (typeof t === 'string' && t.trim()))) throw Error('invalid response')
      const hasModels = Array.isArray(models) && models.length === ids.length
      translations.forEach((t, j) => {
        out[ids[j]] = t
        if (hasModels && t != null && typeof models[j] === 'string' && models[j].trim()) {
          rowModels[ids[j]] = models[j].trim()
        }
      })
    }
    // The Worker alone retries model output. Never re-submit a timed-out batch here.
    const translating = canSpend && cloudConfig().allowTranslate
    try {
      await request(translating ? '/v1/translate' : '/v1/lookup')
      if (translating) {
        didTranslate = true
        consecutiveFailures = 0
      }
    } catch (err) {
      onIssue(`第 ${index + 1} 批${failureLabel(err)}`)
      if (err.status === 401 || !translating) break
      // Only a confirmed, isolated format failure permits more paid batches.
      // Two consecutive bad batches stop spending even if the server is reachable.
      canSpend = err.status === 502 && err.data?.error === 'model_output' && ++consecutiveFailures < 2
      try { await request('/v1/lookup') } catch { break }
    }
  }
  // 整话零缺失时上报完成，供公开库导出；上报失败绝不影响已拿到的译文
  const totalLines = rows.reduce((n, r) => n + (r.text.trim() ? 1 : 0), 0)
  const allTranslated = !skippedByLimit && batches.length > 0 && out.every(v => typeof v === 'string')
  if (
    allTranslated &&
    cloudConfig().enabled &&
    !String(storyId).startsWith('type-text/') &&
    (didTranslate || sawIncomplete)
  ) {
    try {
      await cloudRequest('/v1/complete', { storyId, totalLines })
    } catch {}
  }
  // 兼容既有调用方：返回值仍是 out 数组，模型信息挂在不可枚举属性上
  Object.defineProperty(out, 'models', { value: rowModels })
  return out
}
