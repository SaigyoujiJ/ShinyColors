import config from '../config'
import fetchData, { getHash } from '../utils/fetch'
import { isNewVersion, trimWrap, restoreSpace } from '../utils/'
import parseCsv from '../utils/parseCsv'
import sortWords from '../utils/sortWords'

// 旧实现把全部 CSV 原文累积在 sczh:data 一个值里，每次写入都要 JSON.stringify 整个对象。
// 21 个 CSV 依次写入时累计序列化约 10 MB（首个 18.7 KB → 末次 717.5 KB）。
// 改为「索引（version + hashes）+ 每个文件一个键」，单次写入只处理一个文件，累计降到约 0.73 MB。
const INDEX_KEY = 'sczh:data:index'
const DATA_PREFIX = 'sczh:data:'
const LEGACY_KEY = 'sczh:data'

let index = null

const hashKeyOf = (type) => /(\.csv|\.json)/.test(type) ? type : `${type}.csv`

const removeAll = () => {
  index = null
  try {
    const keys = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key && (key === INDEX_KEY || key === LEGACY_KEY || key.startsWith(DATA_PREFIX))) {
        keys.push(key)
      }
    }
    keys.forEach(key => localStorage.removeItem(key))
  } catch (err) {
    console.error(err)
  }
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
    try { localStorage.removeItem(LEGACY_KEY) } catch (e) {}
    return null
  }
  if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) {
    try { localStorage.removeItem(LEGACY_KEY) } catch (e) {}
    return null
  }
  const written = []
  try {
    Object.keys(legacy).forEach(type => {
      if (type === 'hashes' || type === 'version') return
      const key = DATA_PREFIX + type
      localStorage.setItem(key, legacy[type])
      written.push(key)
    })
    const migrated = { version: legacy.version, hashes: legacy.hashes || {} }
    localStorage.setItem(INDEX_KEY, JSON.stringify(migrated))
    localStorage.removeItem(LEGACY_KEY)
    return migrated
  } catch (err) {
    written.forEach(key => { try { localStorage.removeItem(key) } catch (e) {} })
    try { localStorage.removeItem(INDEX_KEY) } catch (e) {}
    try { localStorage.removeItem(LEGACY_KEY) } catch (e) {}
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
      if (parsed && typeof parsed === 'object' && parsed.hashes) {
        index = parsed
        return index
      }
    } catch (err) {
      console.error(err)
    }
  }
  index = migrateLegacy()
  if (index) return index
  // 索引缺失或损坏、且无法从旧单值缓存迁移：清掉全部数据键，
  // 否则会留下永远读不到的孤儿值白占配额。
  removeAll()
  index = { version: config.version, hashes: {} }
  return index
}

const getLocalData = async (type) => {
  if (ENVIRONMENT === 'development') return false
  const idx = getIndex()
  if (isNewVersion(config.version, idx.version)) {
    removeAll()
    return false
  }
  const { hashes } = await getHash
  const key = hashKeyOf(type)
  const savedHash = idx.hashes[key]
  if (!savedHash || savedHash !== hashes[key]) {
    idx.hashes[key] = hashes[key]
    return false
  }
  try {
    return localStorage.getItem(DATA_PREFIX + type) || false
  } catch (err) {
    console.error(err)
    return false
  }
}

const setLocalData = (type, value) => {
  if (ENVIRONMENT === 'development') return false
  // 缓存空值会让下次读取拿到字符串 "undefined" / "null" 且永不重试，宁可不写。
  if (value == null) return false
  const idx = getIndex()
  const key = hashKeyOf(type)
  const valueKey = DATA_PREFIX + type
  try {
    localStorage.setItem(valueKey, value)
  } catch (err) {
    console.error(err)
    return false
  }
  const newHash = config.hashes?.[key]
  if (newHash) idx.hashes[key] = newHash
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify(idx))
  } catch (err) {
    console.error(err)
    // 索引没落盘就等于没缓存：删掉刚写入的值，避免留下索引不认的孤儿值。
    // 内存索引仍记着该 hash，但值已不存在，getLocalData 会返回 false 并重新拉取。
    try { localStorage.removeItem(valueKey) } catch (e) {}
    return false
  }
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
