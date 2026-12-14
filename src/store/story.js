import fetchData from '../utils/fetch'
import parseCsv from '../utils/parseCsv'
import parseCachedMap from '../utils/parseCachedMap'
import { getList, getLocalData, setLocalData } from './index'
import { trimWrap, trim, uniqueStoryId } from '../utils/index'
import config from '../config'
import { onAiHostChange } from '../utils/aiHost'
import retryOnce from '../utils/retry'

const storyTemp = new Map()
const aiStoryTemp = new Map()
const commStoryMap = new Map()
let commStoryLoaded = false
let storyIndex = null
let aiStoryIndex = null

const getStoryMap = (csv, isAI) => {
  const list = parseCsv(csv)
  const storyMap = new Map()
  const getId = uniqueStoryId()

  const translator = list.find(item => {
    return item.id === '译者'
  }).name || ''
  list.forEach(item => {
    const id = getId(trim(item.id))
    const text = trimWrap(item.text)
    let trans = trimWrap(item.trans, true)
    const name = trim(item.name)
    if (text && trans) {
      if (id && !/^0+$/.test(id) && id !== 'select') {
        storyMap.set(id, trans)
      } else {
        if (id === 'select') {
          storyMap.set(`${text}-select`, trans)
        } else {
          storyMap.set(text, trans)
        }
      }
    }
    if (id && name && id === 'info') {
      storyMap.set('name', name)
    }
  })
  if (isAI) {
    storyMap.set('isAI', `这段剧情由预生成 AI 译文机翻（${translator}）`)
  }
  return storyMap
}

const isCsv = (v) => typeof v === 'string' && v.trim().length > 0

const parseStoryMap = (csv, isAI) => {
  try {
    return getStoryMap(csv, isAI)
  } catch (e) {
    // CSV 结构异常（例如缺少「译者」行）不再让整段剧情翻译中断
    console.warn('[sczh] 剧情 CSV 解析失败，降级到下一层', e)
    return false
  }
}

const getStory = async (name) => {
  if (!storyIndex) {
    // 缓存值必须是键值对数组；形状不合法一律当作未命中重新拉取，
    // 否则会静默降级成空索引、整页剧情翻译消失且无任何提示。
    const cached = parseCachedMap(await getLocalData('story.json'))
    if (cached) {
      storyIndex = cached
    } else {
      const storyIndexData = await retryOnce(
        () => fetchData('/story.json'), Array.isArray, '人工译文索引 story.json'
      )
      const ok = Array.isArray(storyIndexData)
      storyIndex = new Map(ok ? storyIndexData : [])
      // JSON.stringify(Map) 会得到 '{}'，必须转成数组才能被缓存正确还原
      if (ok) setLocalData('story.json', JSON.stringify([...storyIndex]))
    }
  }
  if (storyIndex.has(name)) {
    if (storyTemp.has(name)) {
      return storyTemp.get(name)
    } else {
      const fileName = storyIndex.get(name)
      const csvStr = await retryOnce(
        () => fetchData(`/data/story/${fileName}.csv`), isCsv, `人工译文 ${fileName}.csv`
      )
      if (!isCsv(csvStr)) return false
      const storyMap = parseStoryMap(csvStr, false)
      if (!storyMap) return false
      storyTemp.set(name, storyMap)
      return storyMap
    }
  }

  return false
}

const getAIStory = async (name) => {
  // ai_host 可能是空值或被写成裸域名：先规范化，非 http(s) 一律当没有配置，
  // 否则会拼出 /story.json 这种相对路径，误读到本站的人工译文索引。
  const host = String(config.ai_host || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//.test(host)) return false
  if (!aiStoryIndex) {
    const cached = parseCachedMap(await getLocalData('story-ai.json'))
    if (cached) {
      aiStoryIndex = cached
    } else {
      const aiStoryIndexData = await retryOnce(
        () => fetchData(`${host}/story.json`), Array.isArray, 'LLM 译文索引 story.json'
      )
      const ok = Array.isArray(aiStoryIndexData)
      // 两次都失败时置为空索引：本页不再重复请求，但返回 false 让上层降级到彩云兜底
      aiStoryIndex = new Map(ok ? aiStoryIndexData : [])
      if (ok) setLocalData('story-ai.json', JSON.stringify([...aiStoryIndex]))
    }
  }
  if (aiStoryIndex.has(name)) {
    if (aiStoryTemp.has(name)) {
      return aiStoryTemp.get(name)
    } else {
      const fileName = aiStoryIndex.get(name)
      const csvStr = await retryOnce(
        () => fetchData(`${host}/story/${fileName}.csv`), isCsv, `LLM 译文 ${fileName}.csv`
      )
      if (!isCsv(csvStr)) return false
      const storyMap = parseStoryMap(csvStr, true)
      if (!storyMap) return false
      aiStoryTemp.set(name, storyMap)
      return storyMap
    }
  }

  return false
}

const getCommStory = async () => {
  if (!commStoryLoaded) {
    try {
      const list = await getList('comm-story')
      list.forEach(item => {
        if (item?.text) {
          const text = trimWrap(item.text)
          const trans = trimWrap(item.trans, true)
          if (text && trans && text !== trans) {
            commStoryMap.set(text, trans)
          }
        }
      })
    } catch (e) {
      // 通用剧情表加载失败不应阻断后续所有翻译层
      console.warn('[sczh] 通用剧情表加载失败，继续降级', e)
    }
    commStoryLoaded = true
  }

  return commStoryMap
}

/** 改了 ai_host 之后必须丢掉索引与已解析的 CSV，否则仍会命中旧源的缓存。 */
const resetAIStoryCache = () => {
  aiStoryIndex = null
  aiStoryTemp.clear()
}

// 面板只发通知，清缓存由这里自己做（避免面板反向 import 本模块形成环）
onAiHostChange(resetAIStoryCache)

export { getStoryMap, getCommStory, getAIStory, resetAIStoryCache }
export default getStory
