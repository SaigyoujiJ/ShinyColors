import { cloudRequest, cloudConfig } from './cloud'

// Keep each source line bound to the same speaker even after filtering cache hits.
export const translateCloud = async (storyId, rows, cfg, progress) => {
  const out = rows.map(() => null)
  const batches = []
  let batch = [], size = 0, bytes = 0
  rows.forEach((row, i) => {
    const n = new TextEncoder().encode(JSON.stringify(row)).length
    if (!row.text.trim() || row.text.length > 1500 || row.name.length > 100 || row.id.length > 100 || n > 30000) return
    if (batch.length && (batch.length >= 15 || size + row.text.length > 6000 || bytes + n > 30000)) {
      batches.push(batch); batch = []; size = bytes = 0
    }
    batch.push(i); size += row.text.length; bytes += n
  })
  if (batch.length) batches.push(batch)
  let canSpend = cfg.allowTranslate
  for (const [index, ids] of batches.entries()) {
    if (!cloudConfig().enabled) break
    progress(index + 1, batches.length)
    const body = { storyId, lines: ids.map(i => rows[i]) }
    const request = async path => {
      const { translations } = await cloudRequest(path, body)
      if (!Array.isArray(translations) || translations.length !== ids.length || !translations.every(t => (path === '/v1/lookup' && t === null) || (typeof t === 'string' && t.trim()))) throw Error('invalid response')
      translations.forEach((t, j) => { out[ids[j]] = t })
    }
    try {
      // Worker atomically checks cache before any paid call.
      if (!canSpend || !cloudConfig().allowTranslate) await request('/v1/lookup')
      else await request('/v1/translate')
    } catch (err) {
      if (err.status === 401) break
      canSpend = false
      try { await request('/v1/lookup') } catch { break }
    }
  }
  return out
}
