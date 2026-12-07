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
import { buildSpeakerRegistry, buildTermEntries } from './llmPrompt'
import retryOnce from './retry'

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
 * 自有 LLM 兜底层。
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
      console.warn('[sczh][LLM] 译文行数与原文不一致，放弃本次兜底', {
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
          // autoTrans 先于 transSpeaker 执行，此时 speaker 还是日文原文
          speakerList.push(item && item.speaker ? String(item.speaker) : '')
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

const autoTransCache = new Map()

/**
 * 整段机翻的生命周期进度（覆盖彩云与自有 LLM；批次级进度由 callLLM 发布）。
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

const autoTrans = async (data, name, printText, skip = false) => {
  if (!data.length) return
  const commMap = await getCommStory()
  const typeTextMap = await getTypeTextMap()
  const { textInfo, textList, speakerList } = collectText(data, commMap, typeTextMap)
  if (!textInfo.length) return

  const storyKey = name || data
  const cached = autoTransCache.get(storyKey)
  const hasCache = !!cached
  let fixedTransList = []
  let transHint = ''
  let transStatus = 'ok'

  if (hasCache) {
    fixedTransList = cached.list
    transHint = cached.hint
    transStatus = cached.status
  } else {
    const transApi = fetchInfo.data.trans_api
    let transList = []

    if (config.auto === 'on' && !skip) {
      beginTransProgress()
      try {
        // 译文必须逐句对齐且每条非空，否则视为该层失败
        const isFull = (list) =>
          Array.isArray(list) &&
          list.length === textList.length &&
          list.every(t => t && String(t).trim())

        if (transApi === 'caiyun') {
          const fixedTextList = await preFix(textList)
          const llm = readConfig()

          if (llm.enabled && llm.skipCaiyun) {
            // 第三层直接换成自有大模型：失败的批已在 callLLM 内单独重试 1 次，
            // 这里不再整段重跑，避免重复请求已成功的批
            transList = await llmTrans(fixedTextList, speakerList)
            if (acceptsLlmResult(transList, fixedTextList)) {
              transHint = '这段剧情由自有大模型机翻'
            } else {
              transList = []
              transHint = '机翻失败：自有大模型未返回译文（失败批次已重试 1 次）'
              transStatus = 'error'
            }
          } else {
            // 第三层仍是彩云；失败重试 1 次，仍失败才落到第四层自有大模型
            transList = await retryOnce(
              () => caiyunTrans(fixedTextList), isFull, '彩云小译'
            )
            if (isFull(transList)) {
              transHint = '这段剧情由彩云小译机翻'
            } else {
              transList = []
              if (llm.enabled) {
                const fallback = await llmTrans(fixedTextList, speakerList)
                if (acceptsLlmResult(fallback, fixedTextList)) {
                  transList = fallback
                  transHint = '这段剧情由自有大模型机翻（彩云小译失败）'
                } else {
                  transHint = '机翻失败：彩云小译与自有大模型均未返回译文（失败批次已重试 1 次）'
                  transStatus = 'error'
                }
              } else {
                transHint = '机翻失败：彩云小译未返回译文（已重试 1 次）'
                transStatus = 'error'
              }
            }
          }
        } else {
          transHint = '机翻失败：未配置可用的翻译通道'
          transStatus = 'error'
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
        endTransProgress(
          transStatus === 'ok' ? 'ok' : 'error',
          transStatus === 'ok' ? '机翻完成' : (transHint || '机翻失败')
        )
      }
    }

    // 失败结果不入缓存：下次进入该剧情仍会重新尝试，避免一次抖动锁死整段
    if (transStatus === 'ok' && fixedTransList.length) {
      autoTransCache.set(storyKey, { list: fixedTransList, hint: transHint, status: transStatus })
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

  // 只要确实尝试过机翻就提示：成功显示来源，失败显示原因（红色）
  if (!printText && config.auto === 'on' && !skip) {
    showAiTransHint(transHint || '这段剧情由机翻生成', transStatus)
  }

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
}

export default autoTrans
