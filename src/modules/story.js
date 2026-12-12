import { cloudConfig } from '../utils/cloud'
import { translateCloud } from '../utils/cloudStory'
import { log, replaceWrap, fixWrap, trim, uniqueStoryId } from '../utils/index'
import config from '../config'
import showStoryTool from '../utils/story-tool'
import getStory, { getCommStory, getAIStory } from '../store/story'
import { storyTitle } from './album/title'
import transSpeaker from './story/speaker'
import autoTrans, { hasPendingTransProgress } from '../utils/translation'
import { requestLog } from './request'
import { getModule } from './get-module'
import showAiTransHint from '../utils/aiTransHint'
import { emitLLMProgress } from '../utils/myLLM'
import { setStoryMap } from './story/trackStory'
import { hideTransCover } from '../utils/transCoverHtml'
import { getTextTrans, getSelectTrans } from './story/utils'

export const storyCache = {
  name: '',
  filename: '',
  list: '',
  preview: new Map()
}

let previewLoaded = false
const getPreview = () => {
  if (previewLoaded) return
  previewLoaded = true
  const str = sessionStorage.getItem('sczh:preview')
  if (!str) return
  try {
    const arr = JSON.parse(str)
    const map = new Map(arr)
    for (let [key, value] of map) {
      map.set(key, new Map(value))
    }
    storyCache.preview = map
  } catch (e) {
    log(e)
  }
}

const getCid = (name) => {
  const res = name.match(/\/(\d+)$/)
  return res?.[1] ?? ''
}
const saveData = (data, name) => {
  const _name = name.replace('.json', '')
  const _cid = getCid(_name)
  let filename = storyTitle.get(_cid) || _name.replace(/\//g, '_')
  filename = filename.replace('\u200b', '')
  const list = []
  data.forEach(item => {
    let text = trim(replaceWrap(item.text))
    if (text?.trim()) {
      list.push({
        id: item.id || '0000000000000',
        name: item.speaker || '',
        text,
        trans: ''
      })
    } else if (item.select) {
      list.push({
        id: 'select',
        name: '',
        text: trim(replaceWrap(item.select)),
        trans: ''
      })
    }
  })
  list.push({
    id: 'info', name, text: '', trans: ''
  })
  list.push({
    id: '译者', name: '', text: '', trans: ''
  })
  storyCache.name = name
  storyCache.filename = `${filename}.csv`
  storyCache.list = list
}

const startTrans = (data, storyMap, commMap) => {
  setStoryMap(null, null)
  if (config.transCover === 'on') {
    setStoryMap(storyMap, commMap)
  }
  const getId = uniqueStoryId()
  data.forEach(item => {
    if (item.text && config.transCover !== 'on') {
      const trans = getTextTrans(getId, storyMap, commMap, item)
      if (trans) item.text = trans
    }
    if (item.select) {
      const trans = getSelectTrans(storyMap, commMap, item)
      if (trans) item.select = trans
    }
  })
  if (storyMap.has('isAI')) {
    showAiTransHint(storyMap.get('isAI'))
  }
}

const transStory = async () => {
  const scnModule = await getModule('SCENARIO')
  const originLoad = scnModule.load
  scnModule.load = async function (...args) {
    const res = await originLoad.apply(this, args)
    const type = args[0]
    if (!type) return res
    if (config.dev && type.includes('/assets/json/')) requestLog('STORY', '#ad37c2', args, res)
    if (type.includes('/produce_events/') ||
      type.includes('/produce_communications/') ||
      type.includes('/produce_communications_promises/') ||
      type.includes('/produce_communication_promise_results/') ||
      type.includes('/game_event_communications/') ||
      type.includes('/special_communications/') ||
      type.includes('/mypage_communications/') ||
      type.includes('/produce_communication_cheers/') ||
      type.includes('/produce_communication_auditions/') ||
      type.includes('/produce_communication_televisions/') ||
      type.includes('/business_unit_communication/')
    ) {
      try {
        setStoryMap(null, null)
        // 每次剧情资源开始加载即收起上一场景的浮层。跳过场景时游戏通常
        // 不会再读取 currentTrack getter，清理不能只依赖 track 变化事件。
        if (config.transCover === 'on') hideTransCover()
        if (!Array.isArray(res)) return res
        const name = type.replace(/^\/assets\/json\//, '')
        let storyMap = false
        if (config.story === 'edit') {
          saveData(res, name)
          showStoryTool(storyCache)
        }
        getPreview()
        if (storyCache.preview.has(name)) {
          storyMap = storyCache.preview.get(name)
        } else {
          // 人工译文层失败也吞掉异常，继续往下找自有 LLM / 上游预生成译文
          try {
            storyMap = await getStory(name)
          } catch (e) {
            log(e)
          }
        }
        let commMap = new Map()
        try {
          commMap = await getCommStory()
        } catch (e) {
          log(e)
        }
        const cloud = cloudConfig()
        const cloudOptions = cloud.enabled ? { cloud, translateCloud } : {}
        if (storyMap) {
          if (cloud.enabled && config.auto === 'on' && !storyCache.preview.has(name)) {
            // Supplement missing entries without mutating the upstream in-memory map.
            const merged = new Map(storyMap), getId = uniqueStoryId(), gaps = [], keys = []
            res.forEach((item, i) => {
              if (item.text) {
                const id = getId(item.id), text = fixWrap(item.text)
                if (!getTextTrans(() => id, storyMap, commMap, item)) {
                  gaps.push({ id: item.id || `row-${i}`, text: item.text, speaker: item.speaker })
                  keys.push(id && !/^0+$/.test(id) ? String(id) : text)
                }
              }
              if (item.select && !getSelectTrans(storyMap, commMap, item)) {
                gaps.push({ id: item.id || `row-${i}`, select: item.select })
                keys.push(`${fixWrap(item.select)}-select`)
              }
            })
            if (gaps.length) {
              try {
                if (await autoTrans(gaps, name, false, false, { ...cloudOptions, engines: ['llm'], silentOnFail: true })) {
                  gaps.forEach((row, i) => merged.set(keys[i], row.text || row.select))
                  storyMap = merged
                }
              } catch (e) { log(e) }
            }
          }
          startTrans(res, storyMap, commMap)
        } else if (config.auto === 'on') {
          // ③ 自有大模型：先查本地缓存，miss 才实时调用模型。
          // collectText 会就地替换通用译文，这一层失败必须回滚 data，否则
          // 后面的 storyMap 查表拿到的是已被改写成中文的文本。
          const snapshot = res.map(item => Object.assign({}, item))
          let translated = false
          try {
            translated = await autoTrans(res, name, false, false, {
              ...cloudOptions, engines: ['llm'],
              silentOnFail: true
            })
          } catch (e) {
            log(e)
          }
          if (!translated) {
            snapshot.forEach((item, i) => Object.assign(res[i], item))
            // ④ 上游 ai 域名的一两年前预生成译文，只在自有 LLM 不可用时兜底
            let aiStoryMap = false
            try {
              if (!cloud.enabled || cloud.allowUpstream) aiStoryMap = await getAIStory(name)
            } catch (e) {
              log(e)
            }
            if (aiStoryMap) {
              startTrans(res, aiStoryMap, commMap)
              // 自有 LLM 失败时 end:error 已把按钮标红，这里把最终状态归位为完成。
              // 但若有另一段剧情正在翻译，直接发 end 会提前结束它的进度显示，
              // 那段自己的 endTransProgress 会负责归位。
              if (!hasPendingTransProgress()) {
                emitLLMProgress({ phase: 'end', status: 'ok', current: 0, total: 0, message: '翻译完成' })
              }
            } else {
              // ⑤ 彩云小译：最后兜底
              try {
                await autoTrans(res, name, false, false, { engines: ['caiyun'] })
              } catch (e) {
                log(e)
                showAiTransHint('机翻失败：翻译流程异常', 'error')
              }
            }
          }
        } else {
          await autoTrans(res, name, false, true)
        }
        for (let item of res) {
          await transSpeaker(item)
        }
      } catch (e) {
        log(e)
      }
    }
    return res
  }
}

export default transStory
