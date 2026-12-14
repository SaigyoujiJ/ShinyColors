/**
 * 剧情翻译降级链（src/modules/story.js）的行为回归测试。
 *
 * 目标优先级：
 *   预览缓存 → 人工译文 → 自有 LLM（本地缓存 / 实时） → 上游 ai 预生成 → 彩云兜底
 *
 * fixture 只桩化外部依赖，保留真实的 story.js / translation.js /
 * llmTransCache.js / x64hash128.js / story/utils.js，因此断言的是真实调用顺序，
 * 不是源码文本。运行：node script/verify-translation-priority.mjs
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

const PREFIX = 'sczh:llmtrans:'

const makeFixture = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-priority-'))
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
  for (const sub of ['src/modules/album', 'src/modules/story', 'src/utils', 'src/store']) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true })
  }
  const w = (rel, body) => fs.writeFileSync(path.join(dir, rel), body)
  const copyReal = (rel) => w(rel, addJsExt(fs.readFileSync(path.join(root, rel), 'utf8')))

  for (const rel of [
    'src/utils/cloudStory.js',
    'src/modules/story.js',
    'src/modules/story/utils.js',
    'src/utils/llmTransCache.js'
  ]) copyReal(rel)
  // translation.js 追加一个测试钩子，用来模拟「另一段剧情正在翻译」
  w('src/utils/translation.js',
    addJsExt(fs.readFileSync(path.join(root, 'src/utils/translation.js'), 'utf8')) +
    '\nexport const __setTransRunning = (n) => { transRunning = n }\n')
  fs.copyFileSync(
    path.join(root, 'src/utils/x64hash128.js'),
    path.join(dir, 'src/utils/x64hash128.js')
  )

  // 完成度上报不参与本测试的请求计数（/v1/complete 由 verify-cloud-hint.mjs 覆盖），
  // 其余响应对齐一个「已完整」的服务端，避免影响既有的缓存/部分命中断言。
  w('src/utils/cloud.js', [
    "export const cloudConfig = () => globalThis.testCloud || { enabled: false };",
    "export const cloudRequest = async (path, body) => {",
    "  if (path === '/v1/complete') return {};",
    "  const r = await globalThis.testRequest(path, body);",
    "  return { storyComplete: true, ...(r || {}) };",
    "};"
  ].join('\n'))
  w('src/state.js', `
export const state = {
  order: [],
  human: false,
  upstream: false,
  commTexts: new Map(),
  llmEnabled: true,
  llmFails: false,
  skipCaiyun: false,
  caiyunFails: true,
  llmCalls: 0,
  caiyunCalls: 0,
  hints: [],
  progress: []
}
export const reset = () => {
  state.order = []
  state.hints = []
  state.progress = []
}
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
export default async () => { state.order.push('human'); return state.human }
export const getCommStory = async () => state.commTexts
export const getAIStory = async () => { state.order.push('upstream'); return state.upstream }
`)
  w('src/store/text-fix.js', `
export const getNounFix = async () => new Map()
export const getCaiyunPrefix = async () => new Map()
`)
  w('src/store/name.js', `export const getIdolName = async () => new Map()`)
  w('src/store/typeText.js', `export default async () => new Map()`)
  w('src/utils/fetch.js', `export const fetchInfo = { data: {
  trans_api: 'caiyun',
  hashes: { 'comm-story.csv': 'aaa', 'type-text.csv': 'bbb', 'common.csv': 'ccc',
            'etc/noun-fix.csv': 'ddd', 'etc/caiyun-prefix.csv': 'eee' }
} }`)
  w('src/utils/caiyun.js', `
import { state } from '../state.js'
export default async (lines) => {
  state.caiyunCalls++
  state.order.push('caiyun')
  return state.caiyunFails ? [] : lines.map((l) => 'CY:' + l)
}
`)
  w('src/utils/myLLM.js', `
import { state } from '../state.js'
export const readConfig = () => ({
  enabled: state.llmEnabled, skipCaiyun: state.skipCaiyun, temperature: 0.3, batchSize: 15,
  providerId: 'p1', baseUrl: 'https://api.example.com/v1', model: 'model-a',
  apiKey: 'sk-test', extraBody: {}
})
export const callLLM = async (lines) => {
  state.llmCalls++
  state.order.push('llm')
  if (state.llmFails) return []
  return lines.map((l, i) => 'LLM' + i + ':' + l)
}
export const emitLLMProgress = (e) => { state.progress.push(e) }
export const acceptsLlmResult = (list, src) =>
  Array.isArray(list) && list.length === src.length && list.every((t) => t && String(t).trim())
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
  w('src/modules/album/title.js', `export const storyTitle = new Map()`)
  w('src/modules/story/speaker.js', `export default async () => {}`)
  w('src/modules/request.js', `export const requestLog = () => {}`)
  w('src/modules/get-module.js', `export const getModule = async () => globalThis.__scenario`)
  w('src/modules/story/trackStory.js', `export const setStoryMap = () => {}`)
  w('src/utils/transCoverHtml.js', `export const hideTransCover = () => {}`)
  w('src/utils/story-tool.js', `export default () => {}`)

  const url = (rel) => pathToFileURL(path.join(dir, rel)).href
  return {
    dir,
    config: () => import(url('src/config.js')),
    state: () => import(url('src/state.js')),
    cache: () => import(url('src/utils/llmTransCache.js')),
    translation: () => import(url('src/utils/translation.js')),
    story: () => import(url('src/modules/story.js'))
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
globalThis.sessionStorage = { getItem: () => null }
const fx = makeFixture()
const { state, reset } = await fx.state()
const config = (await fx.config()).default
const cache = await fx.cache()

/** 驱动一次完整的 scnModule.load() 并回传被改写后的资源 */
const loadStory = async (name, data) => {
  reset()
  globalThis.__scenario = {
    load: async () => data.map(item => Object.assign({}, item))
  }
  const mod = await fx.story()
  await mod.default()
  return globalThis.__scenario.load(`/assets/json/game_event_communications/${name}.json`)
}

const makeData = () => [
  { id: '1001', speaker: '', text: 'こんにちは' },
  { id: '1002', speaker: '', text: 'ありがとう' }
]
// 与 store/story.js 的真实 isAI 文案一致；人工译文层不带 isAI
const storyMapOf = (label) => new Map([
  ['こんにちは', `${label}-1`],
  ['ありがとう', `${label}-2`],
  ['isAI', `这段剧情由上游预生成译文机翻（${label}）`]
])
const humanMap = () => new Map([
  ['こんにちは', '人工译文-1'],
  ['ありがとう', '人工译文-2']
])

const defaults = () => {
  state.human = false
  state.upstream = false
  state.commTexts = new Map()
  state.llmEnabled = true
  state.llmFails = false
  state.skipCaiyun = false
  state.caiyunFails = true
  config.auto = 'on'
  config.dev = false
  globalThis.testCloud = { enabled: false }
}

console.log('\n[① 人工译文优先，且不触发任何机翻层]')
defaults()
state.human = humanMap()
state.upstream = storyMapOf('上游预生成')
const dHuman = await loadStory('human', makeData())
check('只查人工译文层', state.order.join(',') === 'human', state.order.join(','))
check('上游 ai / 自有 LLM / 彩云均未被调用',
  !state.order.includes('llm') && !state.order.includes('upstream') && !state.order.includes('caiyun'))
check('人工译文写回', dHuman[0].text === '人工译文-1', dHuman[0].text)

console.log('\n[② 未启用云端时：预生成 AI 优先于自有 LLM]')
defaults()
state.upstream = storyMapOf('预生成')
const llmBefore = state.llmCalls
const dAi = await loadStory('ai-first', makeData())
check('调用顺序为 human → upstream', state.order.join(',') === 'human,upstream', state.order.join(','))
check('自有 LLM 未被调用', !state.order.includes('llm'), state.order.join(','))
check('彩云未被请求', !state.order.includes('caiyun'))
check('模型调用次数未变', state.llmCalls === llmBefore)
check('显示预生成 AI 译文', dAi[0].text === '预生成-1', dAi[0].text)

console.log('\n[③ 未启用云端时：AI 未命中 → 自有 LLM]')
defaults()
const dLlm = await loadStory('llm-after-ai', makeData())
check('调用顺序为 human → upstream → llm',
  state.order.join(',') === 'human,upstream,llm', state.order.join(','))
check('显示自有大模型译文', dLlm[0].text.startsWith('LLM0:'), dLlm[0].text)
check('提示标明自有大模型', state.hints.some(h => h.text.includes('自有大模型')), JSON.stringify(state.hints))

console.log('\n[④ 自有 LLM 本地缓存命中，且不再调用模型]')
defaults()
const disk = [...store.keys()]
  .filter(k => k.startsWith(PREFIX))
  .map(k => [k, store.get(k)])
cache.clear()
disk.forEach(([k, v]) => store.set(k, v))
const cachedCalls = state.llmCalls
const dCached = await loadStory('llm-after-ai', makeData())
check('缓存命中时不再调用模型', state.llmCalls === cachedCalls, `${cachedCalls} → ${state.llmCalls}`)
check('译文来自自有 LLM 缓存', dCached[0].text.startsWith('LLM0:'), dCached[0].text)
check('提示标明本地缓存', state.hints.some(h => h.text.includes('本地缓存')), JSON.stringify(state.hints))

console.log('\n[⑤ 自有 LLM 失败 → 彩云最后兜底]')
defaults()
state.llmFails = true
state.caiyunFails = false
const dCaiyun = await loadStory('caiyun', makeData())
check('调用顺序为 human → upstream → llm → caiyun',
  state.order.join(',') === 'human,upstream,llm,caiyun', state.order.join(','))
check('彩云译文写回', dCaiyun[0].text.startsWith('CY:'), dCaiyun[0].text)

console.log('\n[⑥ collectText 的就地替换被回滚，不干扰 storyMap 查表]')
defaults()
state.commTexts = new Map([['こんにちは', '通用译文']])
state.upstream = new Map([
  ['こんにちは', 'AI 专属译文'],
  ['ありがとう', 'AI 译文2']
])
const dRollback = await loadStory('rollback', makeData())
check('AI 专属译文未被通用译文覆盖', dRollback[0].text === 'AI 专属译文', dRollback[0].text)

console.log('\n[⑦ 全部失败时给出错误提示]')
defaults()
state.llmFails = true
state.caiyunFails = true
await loadStory('all-fail', makeData())
check('失败提示为 error', state.hints.some(h => h.status === 'error'), JSON.stringify(state.hints))

console.log('\n[⑧ 自有 LLM 未启用时直接降级到彩云，不空转]')
defaults()
state.llmEnabled = false
state.caiyunFails = false
const noLlmCalls = state.llmCalls
const dNoLlm = await loadStory('no-llm', makeData())
check('模型未被调用', state.llmCalls === noLlmCalls)
check('调用顺序为 human → upstream → caiyun',
  state.order.join(',') === 'human,upstream,caiyun', state.order.join(','))
check('中间层失败不弹提示', !state.hints.some(h => h.status === 'error'), JSON.stringify(state.hints))

console.log('\n[⑨ 关闭机翻：人工译文 miss 后不触发任何机翻层]')
defaults()
config.auto = 'off'
state.upstream = storyMapOf('预生成')
const offCalls = state.llmCalls
await loadStory('off', makeData())
check('不调用模型', state.llmCalls === offCalls)
check('不请求 AI 预生成', !state.order.includes('upstream'))
check('不请求彩云', !state.order.includes('caiyun'))

console.log('\n[⑩ AI 命中时若另有在途翻译，不提前结束别人的进度]')
defaults()
state.upstream = storyMapOf('预生成')
const transMod = await fx.translation()
transMod.__setTransRunning(1)
const dConcurrent = await loadStory('concurrent', makeData())
const ends = state.progress.filter(e => e.phase === 'end')
check('有在途翻译时不发任何 end', ends.length === 0, JSON.stringify(ends))
check('AI 译文仍正常应用', dConcurrent[0].text === '预生成-1', dConcurrent[0].text)
transMod.__setTransRunning(0)

console.log('\n[⑪ 无在途翻译时，AI 命中把状态归位为完成]')
defaults()
state.upstream = storyMapOf('预生成')
const dRecover = await loadStory('recover', makeData())
check('发出 end:ok 归位', state.progress.some(e => e.phase === 'end' && e.status === 'ok'),
  JSON.stringify(state.progress.filter(e => e.phase === 'end')))
check('AI 译文写回', dRecover[0].text === '预生成-1', dRecover[0].text)

// 以下进入云端场景：共用的请求记录与可编程假云端
const requests = []
globalThis.testCloud = { enabled: true, allowTranslate: true, allowLocal: false, allowUpstream: false }
globalThis.testRequest = async (path, body) => {
  requests.push({ path, body })
  return { translations: body.lines.map(x => '译-' + x.name) }
}

console.log('\n[人工译文文件可用：只做人工 + 通用渲染，不按缺口补译]')
defaults()
state.llmEnabled = false
requests.length = 0
state.human = new Map([['こんにちは', '人工译文-1']])
const partialHuman = await loadStory('human-partial', [
  { id: '1001', speaker: '', text: 'こんにちは' },
  { id: '1002', speaker: '', text: 'ありがとう' },
  { id: '1003', speaker: '', text: '。' },
  { id: '1004', speaker: '', text: '', select: 'はい' }
])
check('人工层命中后不查云端/缓存、不调模型与彩云',
  requests.length === 0 && !state.order.includes('llm') && !state.order.includes('caiyun') && !state.order.includes('upstream'),
  `${requests.length} req / ${state.order.join(',')}`)
check('命中行用人工译文，缺译/纯标点/选项原样保留',
  partialHuman[0].text === '人工译文-1' && partialHuman[1].text === 'ありがとう' &&
  partialHuman[2].text === '。' && partialHuman[3].select === 'はい',
  JSON.stringify(partialHuman.map(x => x.text || x.select)))
check('不提示私人云端译文', !state.hints.some(h => String(h.text).includes('云端')), JSON.stringify(state.hints))

state.human = new Map()
requests.length = 0
const emptyMap = await loadStory('human-empty', makeData())
check('空 Map 也算人工层成功，不升级机翻',
  state.order.join(',') === 'human' && requests.length === 0 &&
  emptyMap[0].text === 'こんにちは' && emptyMap[1].text === 'ありがとう', state.order.join(','))

state.human = new Map([['ありがとう', '']])
requests.length = 0
const emptyTrans = await loadStory('human-empty-trans', makeData())
check('空译保持原文，且不触发任何下游层',
  requests.length === 0 && emptyTrans[0].text === 'こんにちは' && emptyTrans[1].text === 'ありがとう')

// 这一段验证「人工索引未命中时仍走云端」，需要重新打开云端
globalThis.testCloud = { enabled: true, allowTranslate: true, allowLocal: false, allowUpstream: false }
state.human = false
requests.length = 0
const missCloud = await loadStory('index-miss-cloud', makeData())
check('索引未命中时仍按原逻辑用云端',
  requests.length > 0 && missCloud[0].text.includes('译-') &&
  state.hints.some(h => String(h.text).includes('云端')),
  `${requests.length} req / ${missCloud[0].text}`)
state.human=false;requests.length=0;globalThis.testCloud.allowTranslate=false
await loadStory('readonly',makeData())
check('只读模式不调用付费接口',requests.length===1 && requests[0].path==='/v1/lookup')
globalThis.testRequest=async()=>{throw Error('offline')};state.upstream=storyMapOf('不应命中');state.llmEnabled=true
await loadStory('offline',makeData())
check('云端失败不擅自调用本地模型或已禁用的上游',!state.order.includes('llm')&&!state.order.includes('upstream'))
console.log('\n[云端：只有格式错误可继续后续批次，保留失败批里的已有缓存]')
defaults()
state.llmEnabled = false
globalThis.testCloud = { enabled: true, allowTranslate: true, allowLocal: false, allowUpstream: false }
const multi = Array.from({length: 33}, (_, i) => ({id: String(i+1000), speaker: i%2?'愛依':'円香', text: `原文${i}`}))
requests.length = 0
let damaged = true
globalThis.testRequest = async (path, body) => {
  requests.push({path, body})
  if (body.lines[0].id === '1015:text' && damaged) {
    if (path === '/v1/translate') throw Object.assign(new Error('bad'), {status:502, data:{error:'model_output',reason:'count'}})
    return {translations: body.lines.map((_, i) => i===0 ? '旧译' : null)}
  }
  return {translations: body.lines.map(row => path === '/v1/lookup' ? null : '译'+row.text)}
}
const part = await loadStory('recover-cloud',multi)
check('单批格式失败不熔断后续批，失败批只查缓存一次', requests.map(x=>x.path.split('/').pop()).join() === 'translate,translate,lookup,translate')
check('按原下标合并，不用其他译文填补缺口',part[1].text==='译原文1' && part[15].text==='旧译' && part[16].text==='原文16' && part[32].text==='译原文32')
check('诊断带批号，不含剧情正文',requests[0].body.batch===1 && requests[0].body.batches===3 && state.hints.some(h=>h.text.includes('14') && !h.text.includes('原文16')))
check('不把部分命中显示为完整翻译',state.progress.at(-1).status==='partial')
damaged=false;requests.length=0
const recovered=await loadStory('recover-cloud',multi)
check('部分命中不写整段缓存，再次进入可补全',requests.length===3 && recovered[16].text==='译原文16')
for (const [status,error] of [[429,'quota'],[403,'readonly'],[503,'disabled'],[502,'model_failed'],[0,'network']]) {
  requests.length=0
  globalThis.testRequest=async(path,body)=>{
    requests.push({path,body});if(path==='/v1/translate')throw Object.assign(new Error('stop'),{status,data:{error}})
    return { translations: body.lines.map((_,i)=>i===0?'已有缓存':null) }
  }
  const cached=await loadStory('no-spend-'+status,multi)
  check(`全局故障 ${error} 不再付费，只读后续缓存`, requests.filter(x=>x.path==='/v1/translate').length===1 && cached[30].text==='已有缓存')
}
requests.length=0
globalThis.testRequest=async(path,body)=>{requests.push({path,body});return {translations:body.lines.map(r=>'译'+r.name)}}
const blanks = [multi[0], {id:'space',speaker:'他',text:' \n '}, multi[1]]
const spaced=await loadStory('space-cloud',blanks)
await loadStory('space-cloud',blanks)
check('空白不送模型、不报部分、不干扰说话人或持久化', requests.length===1 && requests[0].body.lines.length===2 && spaced[1].text===' \n ' && spaced[2].text==='译愛依')
requests.length = 0
globalThis.testRequest = async (path, body) => {
  requests.push({path, body})
  if (path === '/v1/translate') throw Object.assign(new Error('bad'), {status:502, data:{error:'model_output',reason:'invalid_json'}})
  return {translations: body.lines.map((_, i) => i===0 ? '旧译' : null)}
}
await loadStory('repeated-output',multi)
check('两批连续输出异常后停止付费',requests.filter(x=>x.path==='/v1/translate').length===2 && requests.at(-1).path==='/v1/lookup')
requests.length=0
globalThis.testRequest = async (path, body) => {
  requests.push({path, body})
  return {translations: body.lines.map(row => '译'+row.name)}
}
await loadStory('long-lines',multi.slice(0,3).map(r => ({...r,text:'あ'.repeat(600)})))
check('按本地 3000 字节保护提前切批并保留角色', requests.length===3 && requests[1].body.lines[0].name===multi[1].speaker)
if (fails.length) {
  console.log(`\n失败 ${fails.length} 项：${fails.join(' / ')}`)
  process.exit(1)
}
console.log('\n全部通过')
