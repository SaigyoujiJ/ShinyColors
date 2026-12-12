import { cloudRequest, cloudConfig } from './cloud'

// Keep each source line bound to the same speaker even after filtering cache hits.
const failureLabel = err => {
  if (err.status === 502 && err.data?.error === 'model_output') return '模型输出格式异常'
  return ({ 401: '设备未授权', 403: '设备只读', 409: '其他翻译进行中', 429: '已达调用上限',
    502: '模型请求失败', 503: '服务暂停或不可用' })[err.status] || '请求失败'
}

export const translateCloud = async (storyId, rows, cfg, progress, onIssue = () => {}) => {
  const out = rows.map(row => row.text.trim() ? null : row.text)
  const batches = []
  let batch = [], size = 0, bytes = 0, textBytes = 0
  const encoder = new TextEncoder()
  rows.forEach((row, i) => {
    if (!row.text.trim()) return
    const n = encoder.encode(JSON.stringify(row)).length
    const lineBytes = encoder.encode(row.text).length
    if (row.text.length > 1500 || row.name.length > 100 || row.id.length > 100 || n > 30000) {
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
      const { translations } = await cloudRequest(path, body)
      if (!Array.isArray(translations) || translations.length !== ids.length || !translations.every(t => (path === '/v1/lookup' && t === null) || (typeof t === 'string' && t.trim()))) throw Error('invalid response')
      translations.forEach((t, j) => { out[ids[j]] = t })
    }
    // The Worker alone retries model output. Never re-submit a timed-out batch here.
    const translating = canSpend && cloudConfig().allowTranslate
    try {
      await request(translating ? '/v1/translate' : '/v1/lookup')
      if (translating) consecutiveFailures = 0
    } catch (err) {
      onIssue(`第 ${index + 1} 批${failureLabel(err)}`)
      if (err.status === 401 || !translating) break
      // Only a confirmed, isolated format failure permits more paid batches.
      // Two consecutive bad batches stop spending even if the server is reachable.
      canSpend = err.status === 502 && err.data?.error === 'model_output' && ++consecutiveFailures < 2
      try { await request('/v1/lookup') } catch { break }
    }
  }
  return out
}
