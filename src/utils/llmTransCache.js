/**
 * 自有大模型译文的本地持久化缓存。
 *
 * 存在意义：translation.js 的 autoTransCache 是模块内 Map，页面重载即归零。
 * 上游 ai 域名是服务端预生成的静态 CSV（只下载、不消耗 token），不需要缓存；
 * 只有「降级到自有大模型、真实调用模型」这一层会在每次页面加载重复消耗 token。
 *
 * 设计约束：
 *  - 键名绑定全部输入（原文逐句 / 模型配置 / 插件版本 / 上游词表版本），
 *    任何一项变化自然 miss。不做迁移、不做就地更新——旧译文在读取侧无法
 *    自证是否与当前原文对齐，迁移只会把脏数据带进来。
 *  - 读取侧自证形状：译文数组必须与当前原文逐句对齐；仅对「去空白后非空」
 *    的原文要求译文非空，空白 / 仅换行的台词原位放行。这条规则必须与
 *    myLLM.js 的 acceptsLlmResult 完全一致，否则含空行的剧情能显示译文却
 *    永远无法落盘缓存。任一项不满足一律当作未命中，宁可重翻也不能错行。
 *  - 没有独立索引：淘汰时扫描 localStorage 前缀，避免「索引与值不一致」
 *    带来的孤儿数据与错配（PR #10 两轮 review 的结论）。
 *  - 任何 localStorage 异常都当作未命中 / 写入失败，绝不影响翻译主流程。
 */
import x64hash128 from './x64hash128'

const PREFIX = 'sczh:llmtrans:'
const CACHE_VERSION = 1
// 实测单段剧情译文约 5 KB（120 行 CSV 中的译文列），200 段约 1.2 MB。
// 现有 sczh:data:* 已占约 717 KB，两个上限共同给 localStorage 留出余量。
const MAX_ENTRIES = 200
const MAX_CHARS = 1000000

// collectText / preFix / nounFix / getLLMContext 用到的数据文件；上游更新后
// 旧译文应重生成。etc/idol-name.csv 决定 buildSpeakerRegistry / buildTermEntries
// 注入 system prompt 的说话人注册表与术语表，漏掉会让名表更新后译文不失效。
const WORD_HASH_KEYS = [
  'comm-story.csv',
  'type-text.csv',
  'common.csv',
  'etc/idol-name.csv',
  'etc/noun-fix.csv',
  'etc/caiyun-prefix.csv'
]

// 两级缓存共用这个模块：页面内用内存 Map 挡住重复调用，跨页面刷新用
// localStorage。放在同一个模块里，clear() 才能同时让两级失效——否则清掉
// 磁盘后当前页面仍会命中内存里的旧译文，用户点了「清除」却看不到效果。
const memory = new Map()
const memGet = (key) => memory.get(key)
const memSet = (key, value) => {
  memory.set(key, value)
  return value
}

const removeKey = (key) => {
  try {
    localStorage.removeItem(key)
  } catch (e) {}
}

/**
 * 生成缓存指纹。
 * apiKey 刻意不纳入：换 key 不该让译文失效。
 * batchSize 只影响切批方式、不改变译文内容，也不纳入。
 * speakerList 决定 callLLM 为本批注入哪些人物 / 术语，同一段台词换个说话人
 * 也可能得到不同译文，因此纳入指纹。
 */
const makeKey = ({ name, textList, speakerList, llm, version, hashes }) => {
  const c = llm || {}
  const wordHashes = WORD_HASH_KEYS.map(k => (hashes && hashes[k]) || '').join(',')
  const parts = [
    String(CACHE_VERSION),
    String(version || ''),
    String(name || ''),
    // textList 已包含 commMap / typeTextMap 的影响，是最精确的输入指纹；
    // 它的长度与 textInfo 一致，同时用作读取侧的对齐校验基准。
    JSON.stringify(textList || []),
    JSON.stringify(speakerList || []),
    String(c.providerId || c.activeId || ''),
    String(c.baseUrl || ''),
    String(c.model || ''),
    String(c.temperature == null ? '' : c.temperature),
    typeof c.extraBody === 'string' ? c.extraBody : JSON.stringify(c.extraBody || {}),
    wordHashes
  ]
  return x64hash128(parts.join('\u0000'), 31)
}

const listEntries = () => {
  const out = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(PREFIX)) continue
      const str = localStorage.getItem(key)
      let ts = 0
      if (str) {
        try {
          ts = Number(JSON.parse(str).ts) || 0
        } catch (e) {}
      }
      out.push({ key, ts, size: str ? str.length : 0 })
    }
  } catch (e) {}
  return out
}

/**
 * 按写入时间从旧到新淘汰，直到同时满足条数与字符数上限。
 * 命中时不刷新 ts（FIFO 而非 LRU）：命中路径零写入，避免为了维护热度
 * 反而每次都产生一次 localStorage 写操作。
 */
const evict = (incomingSize, excludeKey) => {
  const entries = listEntries()
    .filter(e => e.key !== excludeKey)
    .sort((a, b) => a.ts - b.ts)
  let count = entries.length + 1
  let total = entries.reduce((s, e) => s + e.size, 0) + incomingSize
  for (const e of entries) {
    if (count <= MAX_ENTRIES && total <= MAX_CHARS) break
    removeKey(e.key)
    count--
    total -= e.size
  }
}

/** 与 myLLM.js 的 isBlankLine 同义。 */
const isBlankLine = (line) => !String(line == null ? '' : line).trim()

/**
 * 必须与 myLLM.js 的 acceptsLlmResult 完全一致：空白 / 仅换行的原文原位放行，
 * 其余每一句必须有去空白后非空的译文。source 是 collectText 产出的 textList，
 * 长度即 textInfo.length，同时充当对齐基准。
 * 若这里额外要求「每条都非空」，含空行的剧情能显示译文却永远写不进缓存。
 */
const isValidList = (list, source) =>
  Array.isArray(list) &&
  Array.isArray(source) &&
  list.length === source.length &&
  source.every((src, i) => {
    if (isBlankLine(src)) return true
    const text = list[i]
    return !!(text && String(text).trim())
  })

const read = (key, source) => {
  const fullKey = PREFIX + key
  let str
  try {
    str = localStorage.getItem(fullKey)
  } catch (e) {
    return null
  }
  if (!str) return null
  try {
    const rec = JSON.parse(str)
    if (!rec || rec.v !== CACHE_VERSION || typeof rec.hint !== 'string') {
      removeKey(fullKey)
      return null
    }
    if (!isValidList(rec.list, source)) {
      // 原文或词表变化导致无法对齐，复用会把译文写到错误的台词上
      removeKey(fullKey)
      return null
    }
    return { list: rec.list, hint: rec.hint }
  } catch (e) {
    removeKey(fullKey)
    return null
  }
}

const write = (key, { list, hint, source }) => {
  if (!isValidList(list, source)) return false
  let str
  try {
    str = JSON.stringify({
      v: CACHE_VERSION,
      ts: Date.now(),
      list,
      hint: String(hint || '')
    })
  } catch (e) {
    return false
  }
  const fullKey = PREFIX + key
  evict(str.length, fullKey)
  try {
    localStorage.setItem(fullKey, str)
    return true
  } catch (e) {
    // 配额仍不足（可能被其它键占用）：清掉本层旧数据后只重试一次，
    // 牺牲旧译文保住刚翻译完的这段。
    listEntries().forEach(item => removeKey(item.key))
    try {
      localStorage.setItem(fullKey, str)
      return true
    } catch (e2) {
      return false
    }
  }
}

/** 手动清除：模型输出不满意时可以让同一段剧情重翻，返回清掉的本地条目数。 */
const clear = () => {
  memory.clear()
  const entries = listEntries()
  entries.forEach(item => removeKey(item.key))
  return entries.length
}

export { makeKey, read, write, clear, memGet, memSet }
export default { makeKey, read, write, clear, memGet, memSet }
