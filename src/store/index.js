import config from '../config'
import fetchData, { getHash } from '../utils/fetch'
import { isNewVersion, trimWrap, restoreSpace } from '../utils/'
import parseCsv from '../utils/parseCsv'
import sortWords from '../utils/sortWords'

// 缓存布局：
//   sczh:data:index          → { version }
//   sczh:data:<type>@<hash>  → 该文件在 manifest 中对应 hash 的原文
//
// 旧实现把全部 CSV 原文累积在 sczh:data 一个值里，每次写入都要 JSON.stringify 整个对象
// （21 个 CSV 依次写入时累计序列化约 10 MB）。
//
// hash 编入键名而不是单独存在索引里：读取时用「当前 manifest 的 hash」拼出键名，
// 一次 getItem 同时确定值与它对应的 hash。由此避开两个问题：
//   1. 跨标签页各持不同 manifest 快照时，一个标签页不可能读到另一个标签页为不同 hash 写入的值；
//   2. 不存在「先更新 hash、后写值」的中间态——值写失败就是键不存在，下次自然重新拉取。
const INDEX_KEY = 'sczh:data:index'
const DATA_PREFIX = 'sczh:data:'
const LEGACY_KEY = 'sczh:data'

let index = null
let indexPersisted = false

const hashKeyOf = (type) => /(\.csv|\.json)/.test(type) ? type : `${type}.csv`

const valueKeyOf = (type, hash) => `${DATA_PREFIX}${type}@${hash}`

const listKeys = () => {
  const keys = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key) keys.push(key)
    }
  } catch (err) {
    console.error(err)
  }
  return keys
}

const removeKey = (key) => {
  try {
    localStorage.removeItem(key)
  } catch (err) {
    console.error(err)
  }
}

const removeAll = () => {
  index = null
  indexPersisted = false
  listKeys().forEach(key => {
    if (key === LEGACY_KEY || key.startsWith(DATA_PREFIX)) removeKey(key)
  })
}

/**
 * 清掉同一 type 下 hash 已过期的键。hash 变化后旧键再也读不到，留着只会白占配额
 * （每次数据更新都会泄漏一份全量数据，几次更新后就会写不进去）。
 * 同时清掉上一版布局留下的裸键 sczh:data:<type>（无 @hash）。
 *
 * 取舍：两个标签页持有不同 manifest 快照时，后写入的一方会清掉另一方的键，
 * 对方读到 miss 后重新拉取。代价是多下载一次，换来「绝不返回 hash 与值错配的数据」。
 * 每个标签页对每个 type 只读一次 localStorage（结果进内存缓存），所以抖动有界。
 */
const removeStale = (type, keepKey) => {
  const prefix = `${DATA_PREFIX}${type}@`
  const bareKey = `${DATA_PREFIX}${type}`
  listKeys().forEach(key => {
    if (key === keepKey || key === INDEX_KEY) return
    if (key === bareKey || key.startsWith(prefix)) removeKey(key)
  })
}

/**
 * 一次性把旧的单值缓存拆成「索引 + 每文件一个键」。
 * 任何一步失败都整体回滚，并删掉旧单值——迁移失败后 getIndex() 会缓存空索引，
 * 旧值再也读不到，留着只会白占约 717 KB 配额，让导致失败的那个配额问题持续存在。
 * 数据可从 CDN 重新拉取，代价只是一次重新下载。
 */
const migrateLegacy = () => {
  let str
  try {
    str = localStorage.getItem(LEGACY_KEY)
  } catch (err) {
    return null
  }
  if (!str) return null
  let legacy
  try {
    legacy = JSON.parse(str)
  } catch (err) {
    removeKey(LEGACY_KEY)
    return null
  }
  if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy) || typeof legacy.version !== 'string') {
    removeKey(LEGACY_KEY)
    return null
  }
  const legacyHashes = legacy.hashes && typeof legacy.hashes === 'object' ? legacy.hashes : {}
  const written = []
  try {
    Object.keys(legacy).forEach(type => {
      if (type === 'hashes' || type === 'version') return
      const hash = legacyHashes[hashKeyOf(type)]
      const value = legacy[type]
      // 旧实现只在 hash 命中时才返回缓存，没有 hash 的键（story-ai.json）从未被读到；
      // 非字符串值说明缓存已损坏。两者都不迁移，让读取路径重新拉取。
      if (!hash || typeof value !== 'string') return
      const key = valueKeyOf(type, hash)
      localStorage.setItem(key, value)
      written.push(key)
    })
    const migrated = { version: legacy.version }
    localStorage.setItem(INDEX_KEY, JSON.stringify(migrated))
    localStorage.removeItem(LEGACY_KEY)
    return migrated
  } catch (err) {
    console.error(err)
    written.forEach(removeKey)
    removeKey(INDEX_KEY)
    removeKey(LEGACY_KEY)
    return null
  }
}

const getIndex = () => {
  if (index) return index
  let str = null
  try {
    str = localStorage.getItem(INDEX_KEY)
  } catch (err) {
    console.error(err)
  }
  if (str) {
    try {
      const parsed = JSON.parse(str)
      if (parsed && typeof parsed === 'object' && typeof parsed.version === 'string') {
        index = parsed
        indexPersisted = true
        return index
      }
    } catch (err) {
      console.error(err)
    }
  }
  const migrated = migrateLegacy()
  if (migrated) {
    index = migrated
    indexPersisted = true
    return index
  }
  // 索引缺失或损坏、且无法从旧单值缓存迁移：清掉全部数据键，
  // 否则会留下永远读不到的孤儿值白占配额。
  removeAll()
  index = { version: config.version }
  return index
}

const isStaleIndex = (idx) => isNewVersion(config.version, idx.version)

const getLocalData = async (type) => {
  if (ENVIRONMENT === 'development') return false
  const idx = getIndex()
  if (isStaleIndex(idx)) {
    removeAll()
    return false
  }
  const { hashes } = await getHash
  const hash = hashes?.[hashKeyOf(type)]
  // 没有 manifest hash 的键（story-ai.json）拼不出键名，与旧实现一样永不缓存。
  if (!hash) return false
  try {
    return localStorage.getItem(valueKeyOf(type, hash)) || false
  } catch (err) {
    console.error(err)
    return false
  }
}

const setLocalData = (type, value) => {
  if (ENVIRONMENT === 'development') return false
  // 缓存空值会让下次读取拿到字符串 "undefined" / "null" 且永不重试，宁可不写。
  if (value == null) return false
  const hash = config.hashes?.[hashKeyOf(type)]
  if (!hash) return false
  const idx = getIndex()
  if (isStaleIndex(idx)) {
    removeAll()
    return false
  }
  // 索引必须先落盘：否则值键写进去也读不到（下次 getIndex 拿不到有效索引会清空全部数据）。
  if (!indexPersisted) {
    try {
      localStorage.setItem(INDEX_KEY, JSON.stringify(idx))
      indexPersisted = true
    } catch (err) {
      console.error(err)
      return false
    }
  }
  const key = valueKeyOf(type, hash)
  try {
    localStorage.setItem(key, value)
  } catch (err) {
    console.error(err)
    return false
  }
  removeStale(type, key)
  return true
}

const listMap = new Map()
const getList = async (name, path) => {
  const csvPath = path || name
  if (listMap.has(name)) {
    return listMap.get(name)
  }
  let csv = await getLocalData(name)
  if (!csv) {
    csv = await fetchData(`/data/${csvPath}.csv`)
    setLocalData(name, csv)
  }
  const list = parseCsv(csv)
  listMap.set(name, list)
  return list
}

const commonStore = (option) => {
  const dataMap = new Map()
  let loaded = false

  const { name, path, ignoreTrans } = option
  const keys = option.keys || {}
  const textKey = keys.text || 'text'
  const transKey = keys.trans || 'trans'

  const getData = async () => {
    if (!loaded) {
      const list = await getList(name, path)
      if (option.sort) {
        sortWords(list, option.sort)
      }
      list.forEach(item => {
        const text = trimWrap(item[textKey])
        const trans = restoreSpace(trimWrap(item[transKey], true))
        if (text && (trans || ignoreTrans)) {
          dataMap.set(text, trans)
        }
      })
      loaded = true
    }
    return dataMap
  }

  return getData
}


export { getLocalData, setLocalData, getList, commonStore }
