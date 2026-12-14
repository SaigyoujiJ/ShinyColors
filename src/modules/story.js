import { cloudConfig } from '../utils/cloud'
import { translateCloud } from '../utils/cloudStory'
import { log, replaceWrap, trim, uniqueStoryId } from '../utils/index'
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
          // 人工译文文件读取并解析成功（含空 Map）即直接走人工 + 通用渲染。
          // 不再按缺口触发云端 / 本地 LLM / 上游 / 彩云，空译、纯标点、缺日文
          // 正文或选项都保持原样，由人工层自己决定覆盖范围。
          startTrans(res, storyMap, commMap)
        } else if (config.auto === 'on') {
          if (cloud.enabled) {
            // 私人云端优先：人工 → 私人云端（→ 本机 LLM 若允许）→ 预生成 AI（若允许）→ 彩云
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
              let aiStoryMap = false
              try {
                if (cloud.allowUpstream) aiStoryMap = await getAIStory(name)
              } catch (e) {
                log(e)
              }
              if (aiStoryMap) {
                startTrans(res, aiStoryMap, commMap)
                if (!hasPendingTransProgress()) {
                  emitLLMProgress({ phase: 'end', status: 'ok', current: 0, total: 0, message: '翻译完成' })
                }
              } else {
                try {
                  await autoTrans(res, name, false, false, { engines: ['caiyun'] })
                } catch (e) {
                  log(e)
                  showAiTransHint('机翻失败：翻译流程异常', 'error')
                }
              }
            }
          } else {
            // 未启用云端：预生成 AI（ai_host）优先，其次自有 LLM，最后彩云
            let aiStoryMap = false
            try {
              aiStoryMap = await getAIStory(name)
            } catch (e) {
              log(e)
            }
            if (aiStoryMap) {
              startTrans(res, aiStoryMap, commMap)
              if (!hasPendingTransProgress()) {
                emitLLMProgress({ phase: 'end', status: 'ok', current: 0, total: 0, message: '翻译完成' })
              }
            } else {
              const snapshot = res.map(item => Object.assign({}, item))
              let translated = false
              try {
                translated = await autoTrans(res, name, false, false, {
                  engines: ['llm'],
                  silentOnFail: true
                })
              } catch (e) {
                log(e)
              }
              if (!translated) {
                snapshot.forEach((item, i) => Object.assign(res[i], item))
                try {
                  await autoTrans(res, name, false, false, { engines: ['caiyun'] })
                } catch (e) {
                  log(e)
                  showAiTransHint('机翻失败：翻译流程异常', 'error')
                }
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
