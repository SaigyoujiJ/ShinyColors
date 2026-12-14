/**
 * 界面零碎文本（src/modules/type-text.js）接入私人云端的回归测试。
 *
 * 核心约束：
 *   1. 上游译文（commMap / typeTextMap）永远优先，命中即原地替换、绝不外发；
 *   2. 只有上游缺失的条目才进入私人 Worker 补译；
 *   3. 传给 Worker 的 storyId 必须匹配 /^[-a-zA-Z0-9_./]{1,200}$/；
 *   4. 无 item.id 的界面文本用内容哈希做行 ID，与数组顺序无关（防重复付费）；
 *   5. 云端关闭时保持原有 skip 行为，不触发任何机翻层。
 *
 * fixture 保留真实的 type-text.js / translation.js / llmTransCache.js /
 * x64hash128.js，只桩化外部依赖。运行：node script/verify-type-text-cloud.mjs
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const fails = []
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + detail : ''}`)
  if (!cond) fails.push(name)
}
const addJsExt = (src) => src.replace(/from ['"](\.[^'"]+)['"]/g, (m, spec) =>
  `from '${spec.endsWith('.js') ? spec : spec + '.js'}'`)

const STORY_ID_RE = /^[-a-zA-Z0-9_./]{1,200}$/

const makeFixture = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-typetext-'))
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
  for (const sub of ['src/modules/album', 'src/utils', 'src/store']) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true })
  }
  const w = (rel, body) => fs.writeFileSync(path.join(dir, rel), body)
  const copyReal = (rel) => w(rel, addJsExt(fs.readFileSync(path.join(root, rel), 'utf8')))

  for (const rel of ['src/modules/type-text.js', 'src/utils/llmTransCache.js']) {
    copyReal(rel)
  }
  {
    // 记录 autoTrans 收到的 name，用于断言非云端分支的缓存键没有退化
    const srcTr = addJsExt(fs.readFileSync(path.join(root, 'src/utils/translation.js'), 'utf8'))
    const hooked = srcTr.replace(
      'const storyKey = name || data',
      'const storyKey = name || data\n  globalThis.__lastStoryName = name'
    )
    if (hooked === srcTr) throw new Error('translation.js hook not applied')
    w('src/utils/translation.js', hooked)
  }
  fs.copyFileSync(path.join(root, 'src/utils/x64hash128.js'), path.join(dir, 'src/utils/x64hash128.js'))

  w('src/state.js', `
export const state = {
  cloudCalls: [],
  caiyunCalls: 0,
  llmCalls: 0,
  hints: [],
  commTexts: new Map(),
  typeTexts: new Map(),
  titleCalls: []
}
export const reset = () => {
  state.cloudCalls = []
  state.caiyunCalls = 0
  state.llmCalls = 0
  state.hints = []
  state.titleCalls = []
}
`)

  // 云端 stub：translateCloud 只记录入参，行为由 state.cloudReply 决定
  w('src/utils/cloudStory.js', `
import { state } from '../state.js'
export const formatCloudHint = ({ models = [], usedLocal = false, localModel = '', remaining = 0, issue = '' } = {}) => {
  const pending = Array.isArray(remaining) ? remaining.length : (Number(remaining) || 0)
  if (pending > 0) return '云端部分命中：' + pending + ' 句保留原文' + (issue ? '（' + issue + '）' : '')
  if (usedLocal) return '云端与本地 LLM 补译'
  return '私人云端译文'
}
export const translateCloud = async (storyId, rows) => {
  state.cloudCalls.push({ storyId, rows: rows.map(r => ({ ...r })) })
  const mode = globalThis.cloudReply || 'all'
  if (mode === 'miss') return rows.map(r => (r.text.trim() ? null : r.text))
  return rows.map(r => (r.text.trim() ? '译:' + r.text : r.text))
}
`)
  w('src/utils/cloud.js', `
export const cloudConfig = () => globalThis.testCloud || { enabled: false }
export const cloudRequest = async () => { throw new Error('cloudRequest should not be hit') }
`)
  w('src/config.js', `export default {
  auto: 'on', dev: false, version: '1.13.0',
  transCover: 'off', story: 'normal'
}`)
  w('src/utils/index.js', `
export const log = () => {}
export const log2 = () => {}
export const replaceWrap = (s) => s
export const fixWrap = (s) => s
export const trim = (s) => String(s == null ? '' : s)
export const uniqueStoryId = () => (id) => id
export const replaceWords = (list) => list
export const replaceQuote = (s) => s
export const storyTextLogStyle = () => ''
export const tagStoryText = () => {}
export const sess = () => {}
`)
  w('src/store/story.js', `
import { state } from '../state.js'
export default async () => false
export const getCommStory = async () => state.commTexts
export const getAIStory = async () => false
`)
  w('src/store/text-fix.js', `
export const getNounFix = async () => new Map()
export const getCaiyunPrefix = async () => new Map()
`)
  w('src/store/name.js', `export const getIdolName = async () => new Map()`)
  w('src/store/typeText.js', `
import { state } from '../state.js'
export default async () => state.typeTexts
`)
  w('src/utils/fetch.js', `export const fetchInfo = { data: {
  trans_api: 'caiyun',
  hashes: { 'comm-story.csv': 'aaa', 'type-text.csv': 'bbb', 'common.csv': 'ccc',
            'etc/noun-fix.csv': 'ddd', 'etc/caiyun-prefix.csv': 'eee' }
} }`)
  w('src/utils/caiyun.js', `
import { state } from '../state.js'
export default async (lines) => {
  state.caiyunCalls++
  return lines.map(l => 'CY:' + l)
}
`)
  w('src/utils/myLLM.js', `
import { state } from '../state.js'
export const readConfig = () => ({
  enabled: true, skipCaiyun: false, temperature: 0.3, batchSize: 15,
  providerId: 'p1', baseUrl: 'https://api.example.com/v1', model: 'model-a',
  apiKey: 'sk-test', extraBody: {}
})
export const callLLM = async (lines) => {
  state.llmCalls++
  return lines.map(l => 'LLM:' + l)
}
export const emitLLMProgress = () => {}
export const acceptsLlmResult = (list, src) =>
  Array.isArray(list) && list.length === src.length && list.every(t => t && String(t).trim())
export const SYSTEM_PROMPT = 'test'
`)
  w('src/utils/llmPrompt.js', `
export const buildSpeakerRegistry = () => []
export const buildTermEntries = () => []
`)
  w('src/utils/retry.js', `export default async (fn) => fn()`)
  w('src/utils/aiTransHint.js', `
import { state } from '../state.js'
export default (text, status) => { state.hints.push({ text, status: status || 'ok' }) }
`)
  w('src/modules/request.js', `
const routes = { get: new Map(), post: new Map() }
const add = (kind) => (list) => {
  list.forEach(([pattern, handler]) => routes[kind].set(pattern, handler))
}
export const router = { get: add('get'), post: add('post') }
export const getRoute = (kind, pattern) => routes[kind].get(pattern)
export const keys = () => ({ get: [...routes.get.keys()], post: [...routes.post.keys()] })
`)
  w('src/modules/album/title.js', `
import { state } from '../../state.js'
export const storyTitle = new Map()
export const transTitleList = async (list, key) => { state.titleCalls.push(key) }
`)

  const url = (rel) => pathToFileURL(path.join(dir, rel)).href
  return {
    dir,
    config: () => import(url('src/config.js')),
    state: () => import(url('src/state.js')),
    typeText: () => import(url('src/modules/type-text.js')),
    request: () => import(url('src/modules/request.js')),
    translation: () => import(url('src/utils/translation.js')),
    cache: () => import(url('src/utils/llmTransCache.js'))
  }
}

// ---- 环境桩 ----
const store = new Map()
globalThis.localStorage = {
  get length() { return store.size },
  key: (i) => [...store.keys()][i] ?? null,
  getItem: (k) => store.has(k) ? store.get(k) : null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k)
}

const fx = makeFixture()
const { state, reset } = await fx.state()
const config = (await fx.config()).default
const tt = await fx.typeText()
const reqMod = await fx.request()
const { getRoute } = reqMod
// 同一路径可能注册了多个 handler（数组），这里统一展开
const runRoute = async (kind, p, d) => {
  const h = getRoute(kind, p)
  if (!h) throw new Error('missing ' + kind + ' route: ' + p)
  for (const fn of (Array.isArray(h) ? h : [h])) await fn(d)
}
const translation = await fx.translation()
const cache = await fx.cache()

const cloudOn = (extra = {}) => {
  globalThis.testCloud = { enabled: true, allowTranslate: true, allowLocal: false, allowUpstream: false, ...extra }
}
const cloudOff = () => { globalThis.testCloud = { enabled: false } }
const defaults = () => {
  cache.clear()
  reset()
  config.auto = 'on'
  config.dev = false
  state.commTexts = new Map()
  state.typeTexts = new Map()
  globalThis.cloudReply = 'all'
  cloudOn()
}

// ---------------------------------------------------------------- ① storyId
console.log('\n[① storyId 合规]')
const src = fs.readFileSync(path.join(root, 'src/modules/type-text.js'), 'utf8')
const declared = [...new Set([...src.matchAll(/'(type-text\/[^']*)'/g)].map(m => m[1]))]
check('声明的 storyId 全部合法', declared.length > 0 && declared.every(id => STORY_ID_RE.test(id)),
  declared.filter(id => !STORY_ID_RE.test(id)).join(',') || `${declared.length} 个`)
check('每个入口都有分类 storyId', declared.length >= 18, `${declared.length} 个`)
check('无日文拼接式 storyId 泄漏到云端', !declared.some(id => /[^\x00-\x7F]/.test(id)))

// 逐个入口实际驱动，收集真正发给云端的 storyId
const driveAll = async () => {
  const run = async (kind, p, d) => {
    const h = getRoute(kind, p)
    if (!h) throw new Error('missing ' + kind + ' route: ' + p)
    const list = Array.isArray(h) ? h : [h]
    for (const fn of list) await fn(d)
  }
  const post = (p, d) => run('post', p, d)
  const get = (p, d) => run('get', p, d)
  await post('myPage', {
    userHomeDeck: {
      userHomeDeckAnimationMember: { mypageComments: [{ comment: 'ホーム1', speakerName: '灯織' }] },
      userHomeAnimationDeck: { userHomeAnimationDeckMembers: [] },
      userHomeDeckMembers: []
    }
  })
  await post('fesTop', { userFesDeck: { userFesDeckMembers: [{ fesTopCharacterReactions: [{ comment: 'デッキ反応' }] }] } })
  await post('produces/actions/(resume|next)', {
    topCharacterReaction: {
      moveReactions: [{ comment: 'うごき' }], skillReleasedReactions: [], touchExReactions: [],
      touchReactions: [], waitReactions: []
    },
    produceStaffComments: [{ comment: 'スタッフ' }],
    gameData: JSON.stringify({ produceAudition: { judges: [{ actionComment: '審査員' }] } }),
    characterComment: [{ comment: 'キャラ' }],
    produceReporterEvent: { produceReporterEventAnswers: [{ comment2: '記者' }] }
  })
  await post('produces/actions/endWeek', { produceStaffSeasonComments: [{ comment: '季節' }] })
  await post('produces/actions/act', { lessonResult: { produceRestComments: [{ comment: 'レッスン' }] } })
  await post('fes(Match|Raid)?Concert/actions/start', { judges: [{ reactionComment: '審査' }] })
  await post('produces/actions/result', { characterTrustLevelUpComments: [{ comment: '信頼' }] })
  await post('produces/({num}/audition|concert)/actions/(start|finish)', {
    produceAudition: { judges: [{ resultWinComment: '合格' }] },
    produceConcert: { judges: [{ resultLoseComment: '不合格' }] },
    produceConcertFanSkillComments: [{ comment1: 'ファン' }],
    characterComment: [{ comment: 'キャラ2' }]
  })
  await post('userProduceHelperSupportIdols', { characterComment: '助っ人', producerComment: 'プロデューサー' })
  await post('userFesTowerPanels/{num}/random', { fesTowerPanelRandom: { mainText: 'パネル', fesTowerPanelRandomChoices: [{ name: '選択肢' }] } })
  await post('userFesTowerPanels/{num}/random/actions/choice', { fesTowerPanelRandomEffect: { resultText: '結果' } })
  await post('userFesTowerAreas/{num}', {
    userFesTowerStages: [{
      userFesTowerPanelHistory: { userFesTowerRandomPanelHistory: { fesTowerPanelRandom: { mainText: '履歴', fesTowerPanelRandomChoices: [] } } }
    }]
  })
  await post('fesTowerEvents/top', {
    userFesTowerEventTopIdols: [
      { fesTowerEventTopCharacterReaction: { comment: '塔反応' } },
      { fesTowerEventTopCharacterReaction: undefined }
    ]
  })
  await get('userProduces', { topCharacterReaction: { moveReactions: [{ comment: 'GET反応' }], skillReleasedReactions: [], touchExReactions: [], touchReactions: [], waitReactions: [] } })
  await get('fes(Match)?Concert/actions/resume', { gameData: JSON.stringify({ judges: [{ actionComment2: '復帰審査' }] }) })
  await tt.transText([{ comment: 'アルバム' }], 'comment')
}

defaults()
await driveAll()
const usedIds = [...new Set(state.cloudCalls.map(c => c.storyId))]
check('实际发给云端的 storyId 全部合法',
  usedIds.length > 0 && usedIds.every(id => STORY_ID_RE.test(id)),
  usedIds.filter(id => !STORY_ID_RE.test(id)).join(',') || `${usedIds.length} 个`)
check('transText 默认走 type-text/misc', usedIds.includes('type-text/misc'), usedIds.join(','))
check('未定义条目被过滤，未产生 undefined 行',
  state.cloudCalls.every(c => c.rows.every(r => typeof r.text === 'string' && r.text.length)))

// ------------------------------------------------------- ② 上游优先
console.log('\n[② 上游译文优先，命中不外发]')
defaults()
state.commTexts = new Map([['共通セリフ', '通用译文']])
state.typeTexts = new Map([['タイプセリフ', '类型译文']])
const mixed = [
  { comment: '共通セリフ', speakerName: '灯織' },
  { comment: 'タイプセリフ' },
  { comment: '未登録セリフ' }
]
await tt.transText(mixed, 'comment', 'type-text/mypage-comments')
check('上游命中项原地替换', mixed[0].comment === '通用译文' && mixed[1].comment === '类型译文',
  `${mixed[0].comment} / ${mixed[1].comment}`)
check('只把缺失项发给云端', state.cloudCalls.length === 1 && state.cloudCalls[0].rows.length === 1 &&
  state.cloudCalls[0].rows[0].text === '未登録セリフ', JSON.stringify(state.cloudCalls.map(c => c.rows.map(r => r.text))))
check('缺失项写回原文位置', mixed[2].comment === '译:未登録セリフ', mixed[2].comment)

defaults()
state.commTexts = new Map([['全ヒット', '全译文']])
const allHit = [{ comment: '全ヒット' }]
await tt.transText(allHit, 'comment')
check('全命中时云端零调用', state.cloudCalls.length === 0, `${state.cloudCalls.length} 次`)
check('全命中不触发彩云与本地模型', state.caiyunCalls === 0 && state.llmCalls === 0)

// ------------------------------------------------- ③ 稳定行 ID
console.log('\n[③ 稳定行 ID 与顺序无关]')
defaults()
const mk = (t) => ({ comment: t })
await tt.transText([mk('あいうえお'), mk('かきくけこ')], 'comment', 'type-text/stable-a')
const idsForward = state.cloudCalls.at(-1).rows.map(r => r.id)
cache.clear()
reset()
await tt.transText([mk('かきくけこ'), mk('あいうえお')], 'comment', 'type-text/stable-a')
const idsBackward = state.cloudCalls.at(-1).rows.map(r => r.id)
check('无 id 时使用内容哈希行 ID',
  idsForward.every(id => /^h-[0-9a-f]{16}:comment$/.test(id)), idsForward.join(','))
check('打乱顺序后同一句台词行 ID 不变',
  idsForward[0] === idsBackward[1] && idsForward[1] === idsBackward[0],
  `${idsForward.join(',')} vs ${idsBackward.join(',')}`)
check('不同台词行 ID 不同', idsForward[0] !== idsForward[1])
check('行 ID 远短于 Worker 100 字符上限', idsForward.every(id => id.length < 100))

cache.clear()
reset()
await tt.transText([{ id: '12345', comment: 'アイドル' }], 'comment', 'type-text/stable-b')
check('有真实 id 时沿用 id:key', state.cloudCalls.at(-1).rows[0].id === '12345:comment',
  state.cloudCalls.at(-1).rows[0].id)
cache.clear()
reset()
await tt.transText([{ id: '0000000000000', comment: 'ゼロID' }], 'comment', 'type-text/stable-c')
check('全零 id 退回内容哈希', /^h-[0-9a-f]{16}:comment$/.test(state.cloudCalls.at(-1).rows[0].id),
  state.cloudCalls.at(-1).rows[0].id)

cache.clear()
reset()
await translation.default([{ text: 'ふつうの剧情' }], 'game_event_communications/400100101', true, false,
  { cloud: globalThis.testCloud, translateCloud: (await import(pathToFileURL(path.join(fx.dir, 'src/utils/cloudStory.js')).href)).translateCloud })
check('普通剧情模式仍用 row-index 行 ID', state.cloudCalls.at(-1).rows[0].id === 'row-0:text',
  state.cloudCalls.at(-1).rows[0].id)

// ------------------------------------- ④ mypageComments / transText 行为
console.log('\n[④ mypageComments 与 transText]')
defaults()
const mypageData = {
  userHomeDeck: {
    userHomeDeckAnimationMember: { mypageComments: [{ comment: 'ホーム台詞', speakerName: '八宮めぐる' }] },
    userHomeAnimationDeck: { userHomeAnimationDeckMembers: [] },
    userHomeDeckMembers: []
  }
}
await getRoute('post', 'myPage')(mypageData)
check('云端命中时写回主页文本',
  mypageData.userHomeDeck.userHomeDeckAnimationMember.mypageComments[0].comment === '译:ホーム台詞',
  mypageData.userHomeDeck.userHomeDeckAnimationMember.mypageComments[0].comment)
check('主页链路不回退彩云', state.caiyunCalls === 0, `${state.caiyunCalls} 次`)
check('说话人取 speakerName', state.cloudCalls[0].rows[0].name === '八宮めぐる',
  state.cloudCalls[0].rows[0].name)
check('说话人替换在翻译之后', state.titleCalls.includes('speakerName'))

defaults()
globalThis.cloudReply = 'miss'
await getRoute('post', 'myPage')({
  userHomeDeck: {
    userHomeDeckAnimationMember: { mypageComments: [{ comment: 'ミス台詞', speakerName: '灯織' }] },
    userHomeAnimationDeck: { userHomeAnimationDeckMembers: [] },
    userHomeDeckMembers: []
  }
})
check('云端未命中时主页不落彩云', state.caiyunCalls === 0, `${state.caiyunCalls} 次`)

defaults()
globalThis.cloudReply = 'miss'
state.caiyunCalls = 0
await getRoute('post', 'produces/actions/endWeek')({ produceStaffComments: [{ comment: 'スタッフ' }] })
check('autoTransText 入口保留彩云兜底', state.caiyunCalls > 0, `${state.caiyunCalls} 次`)

defaults()
cloudOff()
state.commTexts = new Map([['閉じた', '关闭时译文']])
const closed = [{ comment: '閉じた' }, { comment: '閉じていない' }]
await tt.transText(closed, 'comment')
check('云端关闭时仍做上游查表', closed[0].comment === '关闭时译文', closed[0].comment)
check('云端关闭时保持 skip，不触发云端/彩云/本地模型',
  state.cloudCalls.length === 0 && state.caiyunCalls === 0 && state.llmCalls === 0,
  `${state.cloudCalls.length}/${state.caiyunCalls}/${state.llmCalls}`)
check('云端关闭时未命中项保持原文', closed[1].comment === '閉じていない', closed[1].comment)

// ----------------------------------------------- ⑤ 机翻总开关关闭
console.log('\n[⑤ config.auto 关闭时只查上游]')
defaults()
config.auto = 'off'
state.commTexts = new Map([['オフ', '关闭机翻译文']])
const offData = [{ comment: 'オフ' }, { comment: 'オフ未命中' }]
await tt.transText(offData, 'comment', 'type-text/off-test')
await tt.transText(offData, 'comment', 'type-text/off-test')
check('只做上游查表', offData[0].comment === '关闭机翻译文', offData[0].comment)
check('不调用云端', state.cloudCalls.length === 0, `${state.cloudCalls.length} 次`)
check('不调用彩云与本地模型', state.caiyunCalls === 0 && state.llmCalls === 0)
check('未命中项保持原文', offData[1].comment === 'オフ未命中', offData[1].comment)

config.auto = 'on'

console.log('\n[⑥ 边界回归]')
// judges 没有 comment 字段：非云端分支必须用 auditionKeys 拼 name，否则 storyKey 退化成数组、磁盘缓存失效
defaults()
cloudOff()
globalThis.__lastStoryName = null
await runRoute('post', 'produces/({num}/audition|concert)/actions/(start|finish)', {
  produceAudition: { judges: [{ actionComment: 'あ', resultWinComment: 'い' }] }
})
check('未开云端时 judges 的 name 非空',
  typeof globalThis.__lastStoryName === 'string' && globalThis.__lastStoryName.length > 0,
  JSON.stringify(globalThis.__lastStoryName))
check('该 name 与改动前逐字一致（auditionKeys 顺序拼接）',
  globalThis.__lastStoryName === 'あい', JSON.stringify(globalThis.__lastStoryName))
check('name 非空让本机 LLM 磁盘缓存重新生效',
  [...store.keys()].some(k => k.startsWith('sczh:llmtrans:')),
  [...store.keys()].join(',') || '空')

defaults()
cloudOff()
globalThis.__lastStoryName = null
await runRoute('post', 'fes(Match|Raid)?Concert/actions/start', { judges: [{ reactionComment: 'う' }] })
check('fesMatchConcert 同样拼出非空 name', globalThis.__lastStoryName === 'う',
  JSON.stringify(globalThis.__lastStoryName))

// 超长 item.id 会撞 Worker 的 id <= 100 校验，必须回退内容哈希
defaults()
const longId = 'x'.repeat(80)
await tt.transText([{ id: longId, comment: 'ながいID' }], 'comment', 'type-text/long-id')
const longRowId = state.cloudCalls.at(-1).rows[0].id
check('超长 item.id 回退到哈希 ID',
  /^h-[0-9a-f]{16}:comment$/.test(longRowId), longRowId)
check('回退后行 ID 长度安全', longRowId.length <= 100, String(longRowId.length))

defaults()
await tt.transText([{ id: 'y'.repeat(64), comment: '境界ID' }], 'comment', 'type-text/border-id')
const borderRowId = state.cloudCalls.at(-1).rows[0].id
check('64 字符 id 仍沿用 id:key', borderRowId === 'y'.repeat(64) + ':comment', borderRowId.slice(0, 20) + '…')

if (fails.length) {
  console.log(`\n失败 ${fails.length} 项：${fails.join(' / ')}`)
  process.exit(1)
}
console.log('\n全部通过')
