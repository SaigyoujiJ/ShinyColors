import autoTrans from '../utils/translation'
import { log } from '../utils/index'
import { cloudConfig } from '../utils/cloud'
import { translateCloud } from '../utils/cloudStory'
import { router } from './request'
import { transTitleList } from './album/title'

/**
 * 界面零碎文本的云端接入。
 *
 * 两层语义严格分开：
 *   - 上游译文表（commMap / typeTextMap）永远优先，命中即原地替换，绝不外发；
 *   - 只有上游缺失的条目才可能进入私人 Worker 补译。
 *
 * 原来的 name 是日文原文拼接，Worker 会以 storyId 不合法直接 400；这里改为
 * 每个入口固定一个纯 ASCII 分类 id（匹配 /^[-a-zA-Z0-9_./]{1,200}$/），
 * 让缓存键与条目在数组中的位置无关。
 */
const cloudOptions = (cloud) => ({
  cloud, translateCloud, stableRowId: true, silentOnFail: true
})

const auditionKeys = [
  'actionComment', 'actionComment2', 'reactionComment',
  'resultLoseComment', 'resultStartComment', 'resultWinComment'
]

/**
 * 非云端分支沿用的 name 拼接：key 可以是单个字段名，也可以是字段名数组
 * （judges 这类对象没有 comment 字段，必须用 auditionKeys 拼）。
 * name 为空会让 translation.js 的 storyKey 退化成数组，本地 LLM 磁盘缓存失效。
 */
const nameOf = (list, key) => {
  const keys = Array.isArray(key) ? key : [key]
  return list.map(item => keys.map(k => (item && item[k]) || '').join('')).join('').trim()
}

const autoTransText = async (data, key = 'comment', storyId = 'type-text/misc') => {
  if (!data) return
  // fesTowerReaction 等入口偶尔会带 undefined，先清掉再统计
  const list = Array.isArray(data) ? data.filter(Boolean) : data
  if (Array.isArray(list) && !list.length) return
  const cloud = cloudConfig()
  if (cloud.enabled) {
    await autoTrans(list, storyId, true, false, {
      ...cloudOptions(cloud), engines: ['llm', 'caiyun']
    })
    return
  }
  const name = nameOf(list, key)
  await autoTrans(list, name, true)
}

const transText = async (data, key = 'comment', storyId = 'type-text/misc') => {
  if (!data) return
  const list = Array.isArray(data) ? data.filter(Boolean) : data
  if (Array.isArray(list) && !list.length) return
  const cloud = cloudConfig()
  if (cloud.enabled) {
    // 主页/相册这类高频界面文本只用「上游表 → 私人云端」，不回退彩云，
    // 免得刷新一次主页就把彩云额度刷爆。
    await autoTrans(list, storyId, true, false, {
      ...cloudOptions(cloud), engines: ['llm']
    })
    return
  }
  const name = nameOf(list, key)
  await autoTrans(list, name, true, true)
}

const idolMemoryAppealComments = async (data) => {
  if (data.idolMemoryAppealComments) {
    await autoTransText(data.idolMemoryAppealComments, 'comment', 'type-text/idol-memory-appeal')
  }
}

const produceAudition = async (data) => {
  try {
    if (data.produceAudition) {
      const list = data.produceAudition.judges.filter(Boolean)
      await autoTransText(list, auditionKeys, 'type-text/produce-audition')
    }
    if (data.produceConcert) {
      const list = data.produceConcert.judges.filter(Boolean)
      await autoTransText(list, auditionKeys, 'type-text/produce-concert')
    }
    if (data.produceConcertFanSkillComments) {
      await autoTransText(data.produceConcertFanSkillComments, 'comment1', 'type-text/produce-concert-fan-skill')
    }
  } catch (e) {
    log(e)
  }
}

const fesMatchConcert = async (data) => {
  if (data.judges) {
    await autoTransText(data.judges, auditionKeys, 'type-text/fes-match-concert')
  }
}

const mypageComments = async (data) => {
  try {
    let list = []
    if (data.userHomeDeck.userHomeDeckAnimationMember) {
      list = [...data.userHomeDeck.userHomeDeckAnimationMember.mypageComments]
    }
    let animeMembers = data.userHomeDeck.userHomeAnimationDeck.userHomeAnimationDeckMembers
    if (animeMembers) {
      animeMembers.forEach(member => {
        member.mypageComments.forEach(comm => {
          list.push(comm)
        })
        member.mypageConversations.forEach(conv => {
          conv.mypageConversationComments.forEach(comm => {
            list.push(comm)
          })
        })
      })
    }
    if (data.userHomeDeck.userHomeDeckMembers.length) {
      data.userHomeDeck.userHomeDeckMembers.forEach(member => {
        member.mypageComments.forEach(comm => {
          list.push(comm)
        })
      })
    }
    // 先翻译（此时 speakerName 仍是原文），再换说话人名
    await transText(list, 'comment', 'type-text/mypage-comments')
    await transTitleList(list, 'speakerName')
  } catch (e) {
    log(e)
  }
}

const fesDeckReactions = async (data) => {
  if (!data.userFesDeck) return
  try {
    let list = []
    let members  = data.userFesDeck.userFesDeckMembers
    for (let member of members) {
      member.fesTopCharacterReactions.forEach(item => {
        list.push(item)
      })
    }
    await autoTransText(list, 'comment', 'type-text/fes-deck-reactions')
  } catch (e) {
    log(e)
  }
}

const produceHints = async (data) => {
  if (data.produceHints) {
    await transText(data.produceHints, 'text', 'type-text/produce-hints')
  }
}

const topCharacterReaction = async (data) => {
  if (!data.topCharacterReaction) return
  try {
    const list = [
      ...data.topCharacterReaction.moveReactions,
      ...data.topCharacterReaction.skillReleasedReactions,
      ...data.topCharacterReaction.touchExReactions,
      ...data.topCharacterReaction.touchReactions,
      ...data.topCharacterReaction.waitReactions
    ]
    await autoTransText(list, 'comment', 'type-text/top-character-reaction')
  } catch (e) {
    log(e)
  }
}

const lessonResult = async (data) => {
  if (!data.lessonResult) return
  let lr = data.lessonResult
  try {
    let list = []
    if (lr.produceActCutinComment) list = list.concat(lr.produceActCutinComment)
    // if (lr.produceActIdolComment) list = list.concat(lr.produceActIdolComment)
    // if (lr.produceActSupportIdolComments) list = list.concat(lr.produceActSupportIdolComments)
    if (lr.produceRestBoostIdolComment) list = list.concat(lr.produceRestBoostIdolComment)
    if (lr.produceRestBoostSupportIdolComment) list = list.concat(lr.produceRestBoostSupportIdolComment)
    if (lr.produceRestComments) list = list.concat(lr.produceRestComments)
    await autoTransText(list, 'comment', 'type-text/lesson-result')
  } catch (e) {
    log(e)
  }
}

const produceEndWeek = async (data) => {
  let staff = data.produceStaffComments || []
  let concert = data.produceStaffConcertComments || []
  let fail = data.produceStaffFailComments || []
  let season = data.produceStaffSeasonComments || []
  let list = [...staff, ...concert, ...fail, ...season]
  await autoTransText(list, 'comment', 'type-text/produce-end-week')
}

const resumeGamedata = async (data) => {
  if (!data.gameData) return
  try {
    let gData = JSON.parse(data.gameData)
    if (gData.judges) {
      await fesMatchConcert(gData)
    } else {
      await produceAudition(gData)
    }
    data.gameData = JSON.stringify(gData)
  } catch (e) {
    log(e)
  }
}

const resumeRaidGamedata = async (data) => {
  if (!data.gameState || !data.gameState.game_data) return
  try {
    let gData = JSON.parse(data.gameState.game_data)
    if (gData.judges) {
      await fesMatchConcert(gData)
    }
    data.gameState.game_data = JSON.stringify(gData)
  } catch (e) {
    log(e)
  }
}

const characterComment = async (data) => {
  if (!data.characterComment) return
  let list = []
  list = list.concat(data.characterComment)
  await autoTransText(list, 'comment', 'type-text/character-comment')
}

const helperSupportIdols = async (data) => {
  try {
    const cloud = cloudConfig()
    if (cloud.enabled) {
      await autoTrans([data], 'type-text/helper-support-idols', true, false, {
        ...cloudOptions(cloud), engines: ['llm', 'caiyun']
      })
      return
    }
    let name = data.characterComment + data.producerComment
    await autoTrans([data], name, true)
  } catch (e) {
    log(e)
  }
}

const produceReporterAnswer = async (data) => {
  try {
    await autoTransText(data.produceReporterEvent?.produceReporterEventAnswers, 'comment2', 'type-text/produce-reporter-answer')
  } catch (e) {
    log(e)
  }
}

const trustLevelUp = async (data) => {
  try {
    let list = data.characterTrustLevelUpComments
    await autoTransText(list, 'comment', 'type-text/trust-level-up')
  } catch (e) {
    log(e)
  }
}

const fesTowerPanels = async (data) => {
  if (!data.fesTowerPanelRandom) return
  const list = [
    {
      name: data.fesTowerPanelRandom.mainText
    },
    ...data.fesTowerPanelRandom.fesTowerPanelRandomChoices
  ]
  await autoTransText(list, 'name', 'type-text/fes-tower-panels')
  data.fesTowerPanelRandom.mainText = list[0].name
}

const fesTowerPanelsResult = async (data) => {
  if (!data.fesTowerPanelRandomEffect) return
  await autoTransText([data.fesTowerPanelRandomEffect], 'resultText', 'type-text/fes-tower-panels-result')
}

const resumeFesTower = async (data) => {
  for (let stage of data.userFesTowerStages) {
    const history = stage.userFesTowerPanelHistory?.userFesTowerRandomPanelHistory
    if (history) {
      await fesTowerPanels(history)
      await fesTowerPanelsResult(history)
    }
  }
}

const fesTowerReaction = async (data) => {
  const list = data.userFesTowerEventTopIdols?.map(idol => {
    return idol.fesTowerEventTopCharacterReaction
  })
  await autoTransText(list, 'comment', 'type-text/fes-tower-reaction')
}

router.get([
  ['userProduces', topCharacterReaction],
  ['fes(Match)?Concert/actions/resume', resumeGamedata],
])

router.post([
  ['myPage', mypageComments],
  ['fesTop', fesDeckReactions],
  ['produces/actions/(resume|next)', [topCharacterReaction, produceEndWeek, resumeGamedata, characterComment, produceAudition, produceReporterAnswer]],
  ['produces/actions/endWeek', produceEndWeek],
  ['produces/actions/act', lessonResult],
  ['fes(Match|Raid)?Concert/actions/start', fesMatchConcert],
  ['fes(Match)?Concert/actions/resume', resumeGamedata],
  ['fesRaidConcert/actions/resume', resumeRaidGamedata],
  ['produces/actions/result', trustLevelUp],
  ['produces/({num}/audition|concert)/actions/(start|finish)', [produceAudition, characterComment]],
  ['userProduceHelperSupportIdols', helperSupportIdols],
  ['userFesTowerPanels/{num}/random', fesTowerPanels],
  ['userFesTowerPanels/{num}/random/actions/choice', fesTowerPanelsResult],
  ['userFesTowerAreas/{num}', resumeFesTower],
  ['fesTowerEvents/top', fesTowerReaction]
])

export { transText }
