import { getNounFix, getCaiyunPrefix } from '../store/text-fix'
import { replaceWords, log, log2, replaceQuote, fixWrap, replaceWrap, storyTextLogStyle, tagStoryText, sess } from '../utils/index'
import { fetchInfo } from './fetch'
import { getCommStory } from '../store/story'
import { getIdolName } from '../store/name'
import getTypeTextMap from '../store/typeText'
import config from '../config'
import caiyunApi from './caiyun'
import showAiTransHint from '../utils/aiTransHint'
import { readConfig, callLLM, emitLLMProgress, acceptsLlmResult } from './myLLM'
import {
  makeKey as makeLlmCacheKey, read as readLlmCache, write as writeLlmCache,
  memGet, memSet
} from './llmTransCache'
import { buildSpeakerRegistry, buildTermEntries } from './llmPrompt'
import retryOnce from './retry'
import x64hash128 from './x64hash128'
import { formatCloudHint } from './cloudStory'

const joinBr = (list, br, transArr) => {
  br.forEach(count => {
    let i = count
    let str = ''
    while (i >= 0) {
      i--
      let _str = list.shift()
      if (typeof _str === 'string') {
        if (!_str) {
          _str = '……'
        }
        str += _str + '\n'
      }
    }
    if (str) {
      transArr.push(str.slice(0, str.length - 1))
    }
  })
}

const joinText = (list) => {
  let br = []
  let _list = list.map(text => fixWrap(text))
  _list.forEach((text) => {
    let count = [...text].filter(l => l === '\n').length
    br.push(count)
  })
  let query = _list.join('\n')
  return [query, br]
}

const splitText = (text, WORDS_LIMIT = 4000) => {
  let strTemp = ''
  let arr = []
  let count = 0
  text.split('\n').forEach(txt => {
    strTemp += txt
    count += new Blob([txt]).size
    if (count > WORDS_LIMIT) {
      arr.push(strTemp)
      count = 0
      strTemp = ''
    } else {
      strTemp += '\n'
    }
  })
  if (strTemp) {
    arr.push(strTemp.replace(/\n$/, ''))
  }
  return arr
}

const caiyunTrans = async (source) => {
  try {
    let limitTime = sess('caiyuLimit')
    if (limitTime && Date.now() - limitTime < 1000 * 60 * 60) {
      return []
    }
    let [query, br] = joinText(source)
    let textArr = splitText(query)
    let result = await Promise.all(textArr.map(query => {
      return caiyunApi(query.split('\n'))
    }))
    let list = result.reduce((a, b) => a.concat(b))
    let transArr = []
    joinBr(list, br, transArr)
    return transArr
  } catch (e) {
    if (e.message === 'Caiyun api out of limit.') {
      sess('caiyuLimit', Date.now())
    }
    log(e)
    return []
  }
}

/**
 * 名词表 / 说话人注册表的装配层，只构建一次。
 * 远端 idol-name.csv 不可用时退回内置表（28 条偶像 + 制作人 + 七草叶月），
 * 翻译流程不受影响；构建异常同样降级为空上下文。
 */
let llmContextPromise = null
const getLLMContext = () => {
  if (!llmContextPromise) {
    llmContextPromise = (async () => {
      let idolNameMap = null
      try {
        idolNameMap = await getIdolName()
      } catch (e) {
        console.warn('[sczh][LLM] 角色名表加载失败，使用内置名表', e)
      }
      return {
        registry: buildSpeakerRegistry(idolNameMap),
        terms: buildTermEntries(idolNameMap)
      }
    })().catch(() => ({ registry: buildSpeakerRegistry(), terms: buildTermEntries() }))
  }
  return llmContextPromise
}

/**
 * 自有 LLM 翻译层（机翻主力）。
 *
 * 旧实现复用 caiyunTrans 的 joinText/splitText/joinBr「按行」管线：句子内部
 * 换行被当成元素分隔符拆开，与 SYSTEM_PROMPT「每个元素是一句完整台词」矛盾。
 * 现在改为以「句」为单位整体交给 callLLM，由 callLLM 内部按每批最多 15 行切批、
 * 串行请求、逐批校验长度并按原顺序合并。空白或仅换行的原文原位保留，
 * 不因这些空行否决其余译文；失败批的重试由 callLLM 内部逐批完成，这里不再整段重跑。
 * 说话人名与台词一起按批送给 callLLM，由它只注入本批命中的术语与人物。
 */
const llmTrans = async (source, speakers = []) => {
  try {
    const context = await getLLMContext()
    const trans = await callLLM(source, Object.assign({}, context, { speakers }))
    if (!Array.isArray(trans) || trans.length !== source.length) {
      console.warn('[sczh][LLM] 译文行数与原文不一致，放弃本次翻译', {
        expected: source.length,
        received: Array.isArray(trans) ? trans.length : 'not-array',
        hint: '失败批次与原文行范围见上方 [sczh][LLM] 日志'
      })
      return []
    }
    return trans
  } catch (e) {
    console.warn('[sczh][LLM] 翻译流程异常', e)
    return []
  }
}

const textKeys = [
  'text', 'select', 'comment', 'title',
  'actionComment', 'actionComment2', 'reactionComment',
  'resultLoseComment', 'resultStartComment', 'resultWinComment',
  'characterComment', 'producerComment', 'comment1', 'comment2',
  'mainText', 'resultText', 'name'
]
const collectText = (data, commMap, typeTextMap) => {
  const textInfo = []
  const textList = []
  const speakerList = []
  data.forEach((item, index) => {
    textKeys.forEach(key => {
      let text = fixWrap(item[key])
      if (item[key]) {
        if (commMap.has(text)) {
          item[key] = commMap.get(text)
        } else if (typeTextMap.has(text)) {
          item[key] = typeTextMap.get(text)
        } else {
          textInfo.push({ key, index })
          textList.push(text)
          // autoTrans 先于 transSpeaker 执行，此时 speaker 还是日文原文。
          // 主页评论等条目把说话人放在 speakerName，两种字段都要认。
          const rawSpeaker = item && (item.speaker || item.speakerName)
            ? String(item.speaker || item.speakerName)
            : ''
          speakerList.push(rawSpeaker)
        }
      }
    })
  })
  return { textInfo, textList, speakerList }
}

const preFix = async (list) => {
  const cyfMap = await getCaiyunPrefix()
  return replaceWords(list, cyfMap)
}

const nounFix = async (list) => {
  const nounFixMap = await getNounFix()
  return replaceWords(list, nounFixMap)
}

const autoWrap = (text, count) => {
  if (text.length > count && !text.includes('\n')) {
    const len = Math.floor(text.length / 2) + 1
    return text.slice(0, len) + '\n' + text.slice(len, text.length)
  }
  return text
}

/** 整段机翻的生命周期进度（覆盖彩云与自有 LLM；批次级进度由 callLLM 发布）。
 * 并发加载多个剧情时，只在最后一次翻译结束后收起按钮状态。
 */
let transRunning = 0
const beginTransProgress = () => {
  transRunning++
  emitLLMProgress({ phase: 'start', current: 0, total: 0, message: '正在机翻' })
}
const endTransProgress = (status, message) => {
  transRunning = Math.max(0, transRunning - 1)
  if (transRunning === 0) emitLLMProgress({ phase: 'end', status, current: 0, total: 0, message })
}
/** 是否还有其它在途翻译：story.js 用它避免上游译文命中时提前结束别人的进度。 */
const hasPendingTransProgress = () => transRunning > 0

/**
 * 机翻主流程。
 *
 * options.engines 指定本次允许的实时引擎（按优先级顺序）：
 *   ['llm']          自有大模型（含本地缓存），供降级链的第一段使用
 *   ['caiyun']       彩云小译，供最后兜底使用
 *   ['llm','caiyun'] 默认，自有 LLM 优先、彩云兜底（type-text 等非剧情路径）
 * options.silentOnFail 为 true 时失败不弹提示，只返回 false 让上层继续降级。
 * 成功返回 true；失败返回 false 且不修改 data（collectText 的通用译文替换除外）。
 */
const autoTrans = async (data, name, printText, skip = false, options = {}) => {
  if (!data.length) return true
  const commMap = await getCommStory()
  const typeTextMap = await getTypeTextMap()
  const { textInfo, textList, speakerList } = collectText(data, commMap, typeTextMap)
  if (!textInfo.length) return true

  const cloud = options.cloud
  const engines = Array.isArray(options.engines) ? options.engines : ['llm', 'caiyun']
  const enableLlm = engines.includes('llm')
  const enableCaiyun = engines.includes('caiyun')
  const transEnabled = config.auto === 'on' && !skip

  const storyKey = name || data
  // 内存 Map 随页面销毁；这里补一层跨页面刷新的持久化缓存，避免每次重载
  // 都重新调用模型。只有名字是稳定字符串的场景可持久化（type-text 的 name
  // 本身就是原文拼接）；以数组对象为 key 时无法稳定复现，跳过。
  // dev 构建不缓存：调 prompt / 换模型时需要每次真实看到新译文。
  const llmCfg = transEnabled && enableLlm ? readConfig() : null
  const llmEnabled = !!(llmCfg && llmCfg.enabled)
  // 取消勾选「启用自有 LLM」后既不能读磁盘缓存，也不能读内存缓存：用户期望
  // 走上游预生成或彩云，而不是继续显示旧的自有大模型译文。
  const canCache = transEnabled && !config.dev && typeof storyKey === 'string'
  const keyArgs = canCache ? {
    name: storyKey,
    textList,
    speakerList,
    version: config.version,
    hashes: fetchInfo.data?.hashes
  } : null
  // 云端在场且关闭了本地回退时，本地 LLM 缓存不参与任何一级命中：否则旧的
  // 自有大模型译文会截胡云端结果，用户看到的仍是本地旧译。
  const llmCacheEligible = !cloud || cloud.allowLocal === true
  const llmCacheKey = llmCacheEligible && canCache && llmEnabled
    ? makeLlmCacheKey(Object.assign({}, keyArgs, { llm: llmCfg }))
    : null
  // 不带模型配置的输入指纹，供彩云内存缓存绑定原文 / 说话人 / 词表版本。
  const inputKey = canCache ? makeLlmCacheKey(Object.assign({}, keyArgs, { llm: null })) : null

  // 内存缓存必须与磁盘缓存一样按「引擎 + 指纹」隔离：游戏是 SPA，同页内切换
  // 模型、改 temperature / extraBody、改原文都可能发生，只用 storyKey 会返回
  // 旧译文；彩云结果也绝不能被随后 engines:['llm'] 的调用命中。
  // dev 下 canCache 为 false，两级缓存的读写都跳过。
  // 云端优先：开启云端且关闭本地回退时，磁盘上的旧本地 LLM 缓存不能截胡云端译文。
  // 顺序固定为「云端命中 → 本机 LLM 命中 → 彩云命中」，与下游实际请求顺序一致。
  // v2：早期版本只缓存了「私人云端译文」这句文案；升级键名让老剧情重新命中
  // Worker 侧缓存一次（不调用模型），顺带刷新出带模型型号的新提示。
  const cloudKey = cloud && inputKey ? `cloud:v2:${inputKey}` : null
  let cached = null
  let cacheSource = 'none'
  if (cloudKey) {
    const hit = memGet(cloudKey)
    if (hit) {
      cached = hit
      cacheSource = 'cloud'
    } else {
      const diskHit = readLlmCache(cloudKey, textList)
      if (diskHit) {
        cached = memSet(cloudKey, {
          list: diskHit.list, hint: diskHit.hint, status: 'ok'
        })
        cacheSource = 'cloud'
      }
    }
  }
  const memKeys = []
  if (llmCacheKey) memKeys.push({ key: `llm:${llmCacheKey}`, source: 'llm' })
  if (enableCaiyun && inputKey) memKeys.push({ key: `caiyun:${inputKey}`, source: 'caiyun' })

  for (const item of memKeys) {
    if (cached) break
    const hit = memGet(item.key)
    if (hit) {
      cached = hit
      cacheSource = item.source
      break
    }
  }
  if (!cached && llmCacheKey) {
    const hit = readLlmCache(llmCacheKey, textList)
    if (hit) {
      cached = memSet(`llm:${llmCacheKey}`, {
        list: hit.list, hint: `${hit.hint}（本地缓存）`, status: 'ok'
      })
      cacheSource = 'llm'
    }
  }
  if (cached && !cached.status) cached = { ...cached, status: 'ok' }
  const hasCache = !!cached
  let fixedTransList = []
  let transHint = ''
  let transStatus = 'ok'
  let transSource = cacheSource === 'llm' ? 'llm' : 'none'

  if (hasCache) {
    fixedTransList = cached.list
    transHint = cached.hint
    transStatus = cached.status
  } else if (transEnabled) {
    const transApi = fetchInfo.data?.trans_api
    const llm = llmCfg || readConfig()
    // trans_api 只约束彩云通道。自有 LLM 是本地配置，不该被上游 manifest
    // 的一个字段关掉——上游把它改成别的值时自己的模型仍要能用。
    const caiyunAvailable = enableCaiyun && transApi === 'caiyun' && !llm.skipCaiyun
    const llmAvailable = enableLlm && llm.enabled && (!cloud || cloud.allowLocal)

    if (!cloud && !llmAvailable && !caiyunAvailable) {
      transStatus = 'error'
      transHint = '机翻失败：未配置可用的翻译通道'
    } else {
      beginTransProgress()
      try {
        // 译文必须逐句对齐且每条非空，否则视为该层失败
        const isFull = (list) =>
          Array.isArray(list) &&
          list.length === textList.length &&
          list.every(t => t && String(t).trim())

        let transList = []
        const fixedTextList = await preFix(textList)

        // 第一优先：自有大模型。失败的批已在 callLLM 内单独重试 1 次，
        // 这里不再整段重跑，避免重复请求已成功的批。
        if (cloud) {
          // Worker 的缓存键是 sha256([storyId, id, name, text])，而 weakId 回查
          // 只支持 :text / :select。界面文本没有 item.id，若沿用 row-${index}
          // 会随编队/刷新顺序变化而重复付费，因此 stableRowId 模式下用内容哈希。
          const rows = textInfo.map(({ index, key }, i) => {
            const rawId = data[index] ? data[index].id : null
            let id
            if (options.stableRowId) {
              const trimmed = rawId == null ? '' : String(rawId).trim()
              // Worker 限制 id <= 100 字符，超长 id 直接回退内容哈希，避免整行被拒
              id = trimmed && trimmed.length <= 64 && !/^0+$/.test(trimmed)
                ? `${trimmed}:${key}`
                : `h-${x64hash128(fixedTextList[i]).slice(0, 16)}:${key}`
            } else {
              id = `${rawId || `row-${index}`}:${key}`
            }
            return { id, name: speakerList[i], text: fixedTextList[i] }
          })
          let issue = ''
          const partial = await options.translateCloud(name, rows, cloud, (current, total, label) =>
            emitLLMProgress({ phase: 'progress', current: current - 1, total, message: `${label} ${current}/${total}` }),
          reason => { if (!issue) issue = reason })
          const cloudModels = Array.isArray(partial?.models) ? partial.models : []
          const missing = rows.map((_, i) => i).filter(i => partial[i] == null)
          if (missing.length && llmAvailable) {
            const speakerListForMissing = missing.map(i => speakerList[i])
            const missingText = missing.map(i => fixedTextList[i])
            const local = await llmTrans(missingText, speakerListForMissing)
            if (acceptsLlmResult(local, missingText)) missing.forEach((i, j) => { partial[i] = local[j] })
          }
          const remaining = missing.filter(i => partial[i] == null)
          if (!remaining.length) {
            transList = partial
            transHint = formatCloudHint({
              models: cloudModels,
              usedLocal: missing.length > 0,
              localModel: llm?.model,
              remaining: 0
            })
            transSource = 'cloud'
          } else if (partial.some(t => t && t.trim())) {
            transList = partial.map((t, i) => t ?? fixedTextList[i])
            transHint = formatCloudHint({
              models: cloudModels,
              usedLocal: false,
              localModel: llm?.model,
              remaining: remaining.length,
              issue
            })
            transSource = 'partial'
          } else {
            transHint = issue || '云端缓存未命中'
          }
        } else if (llmAvailable) {
          transList = await llmTrans(fixedTextList, speakerList)
          if (acceptsLlmResult(transList, fixedTextList)) {
            transHint = '这段剧情由自有大模型机翻'
            transSource = 'llm'
          } else {
            transList = []
          }
        }

        // 最后兜底：彩云小译。只在自有 LLM 不可用或未返回译文时才尝试。
        if (!transList.length && caiyunAvailable) {
          transList = await retryOnce(() => caiyunTrans(fixedTextList), isFull, '彩云小译')
          if (isFull(transList)) {
            transHint = '这段剧情由彩云小译机翻'
            transSource = 'caiyun'
          } else {
            transList = []
          }
        }

        if (!transList.length) {
          transStatus = 'error'
          if (cloud) {
            transHint = '云端翻译未完成：' + (transHint || '未收到译文')
          } else if (llmAvailable && caiyunAvailable) {
            transHint = '机翻失败：自有大模型与彩云小译均未返回译文（失败批次已重试 1 次）'
          } else if (llmAvailable) {
            transHint = '机翻失败：自有大模型未返回译文（失败批次已重试 1 次）'
          } else {
            transHint = '机翻失败：彩云小译未返回译文（已重试 1 次）'
          }
        }
        if (!Array.isArray(transList)) transList = []
        fixedTransList = await nounFix(transList)
      } catch (e) {
        // 后处理（名词替换等）抛错时也要如实标记失败，避免按钮误报「完成」
        transStatus = 'error'
        transHint = `机翻失败：流程异常（${e && e.message ? e.message : e}）`
        throw e
      } finally {
        // 无论成功、失败还是中途抛错，都要收起按钮的「翻译中」状态
        const partialDone = transSource === 'partial' && transStatus === 'ok'
        endTransProgress(
          partialDone ? 'partial' : transStatus,
          partialDone ? transHint : transStatus === 'ok' ? '机翻完成' : (transHint || '机翻失败')
        )
      }
    }

    // 失败结果不入缓存：下次进入该剧情仍会重新尝试，避免一次抖动锁死整段
    if (transStatus === 'ok' && fixedTransList.length) {
      const entry = { list: fixedTransList, hint: transHint, status: transStatus }
      if (transSource === 'cloud' && cloudKey) {
        memSet(cloudKey, entry)
        writeLlmCache(cloudKey, { list: fixedTransList, hint: transHint, source: textList })
      } else if (transSource === 'llm' && llmCacheKey) {
        memSet(`llm:${llmCacheKey}`, entry)
        // 只持久化自有大模型的成功译文：彩云走上游共享通道，不消耗用户 token。
        // source 传原文逐句，让写入校验与 acceptsLlmResult 使用同一套规则。
        writeLlmCache(llmCacheKey, {
          list: fixedTransList,
          hint: transHint,
          source: textList
        })
      } else if (transSource === 'caiyun' && enableCaiyun && inputKey) {
        memSet(`caiyun:${inputKey}`, entry)
      }
    }
  }
  if (!hasCache && (config.dev || !name || printText)) {
    let mergedList = []
    textList.forEach((text, index) => {
      mergedList.push([replaceWrap(text), replaceWrap(fixedTransList[index])])
    })
    let _log = log
    if (!name || printText) _log = log2
    const text = storyTextLogStyle(mergedList)
    _log(text)
  }

  // 机翻关闭（skip）：collectText 已完成通用译文替换，只需打标记。
  // 此时不写回任何机翻译文，也不弹提示。
  if (!transEnabled) {
    tagStoryText(data)
    return true
  }

  const ok = transStatus === 'ok' && fixedTransList.length === textInfo.length
  if (!ok) {
    // 失败时既不写回也不打零宽标记：上层还要用 storyMap 路径继续降级，
    // 把未翻译的文本标记成「已机翻」会让后续查表与重复处理判定失真。
    if (!options.silentOnFail && !printText) {
      showAiTransHint(transHint || '机翻失败', 'error')
    }
    return false
  }

  // 成功显示来源；silentOnFail 只压掉中间层的失败提示，不影响成功提示。
  if (!printText) showAiTransHint(transHint || '这段剧情由机翻生成', 'ok')

  fixedTransList.forEach((trans, idx) => {
    let _trans = trans
    const { key, index } = textInfo[idx]

    if (key === 'select') {
      _trans = autoWrap(_trans, 8)
    }
    _trans = replaceQuote(_trans)
    data[index][key] = _trans
  })

  tagStoryText(data)
  return true
}

export { hasPendingTransProgress }
export default autoTrans
