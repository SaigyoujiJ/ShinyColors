/**
 * 自有大模型译文本地缓存（src/utils/llmTransCache.js）的行为回归测试。
 *
 * 两组验证：
 *  A. 缓存模块本身：命中、各类失效、错配防护、淘汰、配额异常、clear 隔离。
 *  B. autoTrans 接线：模拟「页面重载后重新注入脚本」，断言第二次不再调用模型；
 *     并验证彩云 / 失败 / dev / 关闭机翻这四类结果不会写进缓存。
 *
 * 全部为行为断言，不含对源码文本或压缩产物的正则匹配，重构不会误报。
 * 运行：node script/verify-llm-trans-cache.mjs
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

const PREFIX = 'sczh:llmtrans:'

/** 可注入故障的 localStorage 桩 */
const makeStorage = () => {
  const map = new Map()
  const state = { writes: 0, failNextSet: false, blockGet: false }
  const storage = {
    get length() { return map.size },
    key(i) { return [...map.keys()][i] ?? null },
    getItem(k) {
      if (state.blockGet) throw new Error('storage blocked')
      return map.has(k) ? map.get(k) : null
    },
    setItem(k, v) {
      if (state.failNextSet) {
        state.failNextSet = false
        throw new Error('QuotaExceededError')
      }
      map.set(k, String(v))
      state.writes++
    },
    removeItem(k) { map.delete(k) },
    // 测试辅助
    _map: map,
    _state: state,
    raw(k) { return map.get(k) },
    keys() { return [...map.keys()] }
  }
  globalThis.localStorage = storage
  return storage
}

const tmpDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-llm-cache-'))
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
  fs.mkdirSync(path.join(dir, 'src/utils'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'src/store'), { recursive: true })
  return dir
}

const copyCacheModule = (dir) => {
  fs.copyFileSync(
    path.join(root, 'src/utils/x64hash128.js'),
    path.join(dir, 'src/utils/x64hash128.js')
  )
  const src = fs.readFileSync(path.join(root, 'src/utils/llmTransCache.js'), 'utf8')
    .replace("from './x64hash128'", "from './x64hash128.js'")
  fs.writeFileSync(path.join(dir, 'src/utils/llmTransCache.js'), src)
}

const importFresh = (file) =>
  import(pathToFileURL(file).href + '?t=' + Math.random())

// ---------------------------------------------------------------- A. 模块

console.log('\n[缓存模块：命中与基本形状]')
const dirA = tmpDir()
copyCacheModule(dirA)
const storage = makeStorage()
const cache = await importFresh(path.join(dirA, 'src/utils/llmTransCache.js'))

const baseArgs = {
  name: 'game_event_communications/400107299.json',
  textList: ['こんにちは', 'ありがとう'],
  speakerList: ['', '桜木真乃'],
  llm: {
    providerId: 'p1', baseUrl: 'https://api.example.com/v1', model: 'model-a',
    temperature: 0.3, apiKey: 'sk-secret', extraBody: { thinking: false }
  },
  version: '1.13.0',
  hashes: { 'comm-story.csv': 'aaa', 'type-text.csv': 'bbb', 'common.csv': 'ccc',
    'etc/idol-name.csv': 'nnn', 'etc/noun-fix.csv': 'ddd', 'etc/caiyun-prefix.csv': 'eee' }
}
const key = cache.makeKey(baseArgs)
const SRC = baseArgs.textList
check('生成 32 位 hex 指纹', /^[0-9a-f]{32}$/.test(key), key)
check('未写入时读取为 null', cache.read(key, SRC) === null)
check('写入成功', cache.write(key, { list: ['你好', '谢谢'], hint: '这段剧情由自有大模型机翻', source: SRC }) === true)
const hit = cache.read(key, SRC)
check('写入后命中', !!hit && hit.list.join('|') === '你好|谢谢')
check('hint 原样保留', !!hit && hit.hint === '这段剧情由自有大模型机翻')
check('命中不产生写入（FIFO 零写入）', (() => {
  const before = storage._state.writes
  cache.read(key, SRC)
  return storage._state.writes === before
})())

console.log('\n[缓存模块：指纹失效维度]')
const diff = (patch) => cache.makeKey({ ...baseArgs, ...patch })
const diffLlm = (patch) => diff({ llm: { ...baseArgs.llm, ...patch } })
check('原文变化 → 不同 key', diff({ textList: ['こんにちは', 'さようなら'] }) !== key)
check('name 变化 → 不同 key', diff({ name: 'another.json' }) !== key)
check('插件版本变化 → 不同 key', diff({ version: '1.13.1' }) !== key)
check('模型变化 → 不同 key', diffLlm({ model: 'model-b' }) !== key)
check('baseUrl 变化 → 不同 key', diffLlm({ baseUrl: 'https://other.example.com/v1' }) !== key)
check('temperature 变化 → 不同 key', diffLlm({ temperature: 0.7 }) !== key)
check('extraBody 变化 → 不同 key', diffLlm({ extraBody: { thinking: true } }) !== key)
check('词表 hash 变化 → 不同 key', diff({ hashes: { ...baseArgs.hashes, 'etc/noun-fix.csv': 'fff' } }) !== key)
check('角色名表 hash 变化 → 不同 key', diff({ hashes: { ...baseArgs.hashes, 'etc/idol-name.csv': 'fff' } }) !== key)
check('说话人列表变化 → 不同 key', diff({ speakerList: ['', '八宮めぐる'] }) !== key)
check('apiKey 变化 → 同一 key（换 key 不该重翻）', diffLlm({ apiKey: 'sk-rotated' }) === key)

console.log('\n[缓存模块：读取侧自证形状，防台词错行]')
check('期望长度不匹配 → 拒绝复用', cache.read(key, ['甲', '乙', '丙']) === null)
check('长度不匹配时删除脏键', !storage.keys().includes(PREFIX + key))
cache.write(key, { list: ['你好', '谢谢'], hint: 'h', source: SRC })
storage._map.set(PREFIX + 'corrupt', '{not json')
check('非法 JSON → 返回 null 并删除', cache.read('corrupt', ['甲']) === null && !storage.keys().includes(PREFIX + 'corrupt'))
storage._map.set(PREFIX + 'empty', JSON.stringify({ v: 1, ts: 1, hint: 'h', list: ['有译文', '  '] }))
check('译文含空白项 → 返回 null 并删除', cache.read('empty', SRC) === null && !storage.keys().includes(PREFIX + 'empty'))
storage._map.set(PREFIX + 'oldver', JSON.stringify({ v: 99, ts: 1, hint: 'h', list: ['a', 'b'] }))
check('缓存格式版本不匹配 → 返回 null 并删除', cache.read('oldver', SRC) === null && !storage.keys().includes(PREFIX + 'oldver'))
check('getItem 抛错 → 返回 null 不抛', (() => {
  storage._state.blockGet = true
  let r
  try { r = cache.read(key, SRC) } catch (e) { r = 'THREW' }
  storage._state.blockGet = false
  return r === null
})())

console.log('\n[缓存模块：含空白 / 仅换行台词，校验规则与 acceptsLlmResult 一致]')
const BLANK_SRC = ['こんにちは', '\n', ' ', 'ありがとう']
const blankKey = cache.makeKey({ ...baseArgs, textList: BLANK_SRC, speakerList: ['', '', '', ''] })
check('空白台词对应的空译文允许写入',
  cache.write(blankKey, { list: ['你好', null, '', '谢谢'], hint: 'h', source: BLANK_SRC }) === true)
const blankHit = cache.read(blankKey, BLANK_SRC)
check('空白台词对应的空译文允许命中', !!blankHit && blankHit.list.length === 4)
check('命中译文逐句对齐不错行', !!blankHit && blankHit.list[0] === '你好' && blankHit.list[3] === '谢谢')
check('非空原文对应空译文仍被拒绝',
  cache.write('blankbad', { list: ['你好', '', '', ''], hint: 'h', source: BLANK_SRC }) === false)
check('空白台词但译文数量不对仍被拒绝',
  cache.write('blanklen', { list: ['你好', ''], hint: 'h', source: BLANK_SRC }) === false)

console.log('\n[缓存模块：写入校验与配额异常]')
check('list 长度不匹配 → 拒绝写入', cache.write('badlen', { list: ['只有一条'], hint: 'h', source: SRC }) === false)
check('list 含空串 → 拒绝写入', cache.write('badval', { list: ['有', ''], hint: 'h', source: SRC }) === false)
check('被拒绝的写入不落盘', !storage.keys().some(k => k.includes('badlen') || k.includes('badval')))
check('配额写入失败后清旧键重试成功', (() => {
  storage._state.failNextSet = true
  const ok = cache.write('retry', { list: ['甲', '乙'], hint: 'h', source: SRC })
  // 第一次失败后模块会清掉本层旧键重试，应最终成功
  return ok === true && !!cache.read('retry', SRC)
})())

console.log('\n[缓存模块：淘汰与 clear 隔离]')
storage._map.clear()
const many = []
for (let i = 0; i < 205; i++) {
  const k = cache.makeKey({ ...baseArgs, name: 'story-' + i })
  many.push(k)
  cache.write(k, { list: ['译文甲', '译文乙'], hint: 'h', source: SRC })
}
const survivors = many.filter(k => storage.keys().includes(PREFIX + k))
check('条数上限生效（不超过 200）', storage.keys().filter(k => k.startsWith(PREFIX)).length <= 200,
  `${storage.keys().filter(k => k.startsWith(PREFIX)).length} 条`)
check('最旧的条目先被淘汰', !survivors.includes(many[0]) && survivors.includes(many[204]))
storage._map.set('sczh:data:name@h1', 'KEEP')
storage._map.set('sczh:llm', 'KEEP')
const removed = cache.clear()
check('clear 返回清掉的条目数', removed === 200, `${removed} 条`)
check('clear 只清本层前缀', storage.keys().filter(k => k.startsWith(PREFIX)).length === 0 &&
  storage.raw('sczh:data:name@h1') === 'KEEP' && storage.raw('sczh:llm') === 'KEEP')

// ---------------------------------------------------------------- B. 接线

/**
 * translation.js 集成 fixture。所有外部依赖换成最小桩，只保留真实的
 * translation.js 与 llmTransCache.js / x64hash128.js。
 */
const makeTranslationFixture = () => {
  const dir = tmpDir()
  copyCacheModule(dir)
  const translation = fs.readFileSync(path.join(root, 'src/utils/translation.js'), 'utf8')
    .replace(/from ['"](\.[^'"]+)['"]/g, (m, spec) =>
      `from '${spec.endsWith('.js') ? spec : spec + '.js'}'`)
  fs.writeFileSync(path.join(dir, 'src/utils/translation.js'), translation)

  const w = (rel, body) => fs.writeFileSync(path.join(dir, rel), body)

  w('src/state.js', `
export const state = {
  skipCaiyun: false,
  llmEnabled: true,
  llmFails: false,
  caiyunFails: true,
  model: 'model-a',
  apiKey: 'sk-test',
  llmCalls: 0,
  caiyunCalls: 0,
  order: [],
  hints: []
}
`)
  w('src/config.js', `export default { auto: 'on', dev: false, version: '1.13.0' }`)
  w('src/utils/fetch.js', `export const fetchInfo = { data: {
  trans_api: 'caiyun',
  hashes: { 'comm-story.csv': 'aaa', 'type-text.csv': 'bbb', 'common.csv': 'ccc',
            'etc/idol-name.csv': 'nnn', 'etc/noun-fix.csv': 'ddd', 'etc/caiyun-prefix.csv': 'eee' }
} }`)
  w('src/store/text-fix.js', `
export const getNounFix = async () => new Map()
export const getCaiyunPrefix = async () => new Map()
`)
  w('src/utils/index.js', `
export const replaceWords = (list) => list
export const log = () => {}
export const log2 = () => {}
export const replaceQuote = (s) => s
export const fixWrap = (s) => s
export const replaceWrap = (s) => s
export const storyTextLogStyle = () => ''
export const tagStoryText = () => {}
export const sess = () => {}
`)
  w('src/store/story.js', `export const getCommStory = async () => new Map()`)
  w('src/store/name.js', `export const getIdolName = async () => new Map()`)
  w('src/store/typeText.js', `export default async () => new Map()`)
  w('src/utils/caiyun.js', `
import { state } from '../state.js'
export default async (lines) => {
  state.caiyunCalls++
  state.order.push('caiyun')
  return state.caiyunFails ? [] : lines.map((l) => 'CY:' + l)
}
`)
  w('src/utils/aiTransHint.js', `
import { state } from '../state.js'
export default (text, status) => { state.hints.push({ text, status }) }
`)
  w('src/utils/myLLM.js', `
import { state } from '../state.js'
export const readConfig = () => ({
  enabled: state.llmEnabled, skipCaiyun: state.skipCaiyun, temperature: 0.3, batchSize: 15,
  providerId: 'p1', baseUrl: 'https://api.example.com/v1', model: state.model,
  apiKey: state.apiKey, extraBody: {}
})
export const callLLM = async (lines) => {
  state.llmCalls++
  state.order.push('llm')
  if (state.llmFails) return []
  // 与真实的 callLLM 一致：空白 / 仅换行的原文原位保留（返回空串）
  return lines.map((l, i) => String(l == null ? '' : l).trim() ? '译文' + i + ':' + l : '')
}
export const emitLLMProgress = () => {}
// 与真实的 myLLM.acceptsLlmResult 一致：空白 / 仅换行的原文原位放行
export const acceptsLlmResult = (list, src) =>
  Array.isArray(list) && Array.isArray(src) && list.length === src.length &&
  src.every((s, i) => String(s == null ? '' : s).trim() ? !!(list[i] && String(list[i]).trim()) : true)
export const SYSTEM_PROMPT = 'test'
`)
  w('src/utils/llmPrompt.js', `
export const buildSpeakerRegistry = () => []
export const buildTermEntries = () => []
`)
  w('src/utils/retry.js', `export default async (fn) => fn()`)
  // translation.js 现在从 cloudStory 取提示文案格式；cloud.js 只需满足导入
  w('src/utils/cloudStory.js', fs.readFileSync(path.join(root, 'src/utils/cloudStory.js'), 'utf8')
    .replaceAll("from './cloud'", "from './cloud.js'"))
  w('src/utils/cloud.js', `export const cloudConfig = () => ({ enabled: false })\nexport const cloudRequest = async () => { throw new Error('unused in fixture') }`)

  return {
    dir,
    // config / state / fetchInfo / cache 必须与桩内部的固定 URL 一致，
    // 否则拿到的是另一个实例；只有 translation.js 带 query 重新实例化。
    loadConfig: () => import(pathToFileURL(path.join(dir, 'src/config.js')).href),
    loadState: () => import(pathToFileURL(path.join(dir, 'src/state.js')).href),
    loadFetch: () => import(pathToFileURL(path.join(dir, 'src/utils/fetch.js')).href),
    loadCache: () => import(pathToFileURL(path.join(dir, 'src/utils/llmTransCache.js')).href),
    loadTranslation: () => importFresh(path.join(dir, 'src/utils/translation.js'))
  }
}

console.log('\n[接线：页面重载后仍命中，且不再调用模型]')
const fx = makeTranslationFixture()
const state = (await fx.loadState()).state
const config = (await fx.loadConfig()).default
const fetchInfo = (await fx.loadFetch()).fetchInfo
const bCache = await fx.loadCache()
const st = makeStorage()
const makeData = () => [{ text: 'こんにちは', speaker: '' }, { text: 'ありがとう', speaker: '' }]
const NAME = 'game_event_communications/400107299.json'
const countKeys = () => st.keys().filter(k => k.startsWith(PREFIX)).length
let seq = 0
const freshName = () => `order-story-${++seq}.json`

/**
 * 精确模拟页面重载：内存级 Map 归零、localStorage 保留，再重新注入脚本。
 * 两级缓存都在 llmTransCache 模块内，只重新 import translation.js 清不掉
 * 内存 Map，必须显式 clear() 后把磁盘快照放回去。
 */
const reloadPage = async () => {
  const snapshot = st.keys()
    .filter(k => k.startsWith(PREFIX))
    .map(k => [k, st.raw(k)])
  bCache.clear()
  snapshot.forEach(([k, v]) => st._map.set(k, v))
  return fx.loadTranslation()
}

const t1 = await fx.loadTranslation()
const d1 = makeData()
check('首次翻译返回 true', await t1.default(d1, NAME) === true)
check('首次翻译调用了模型', state.llmCalls === 1, `${state.llmCalls} 次`)
check('首次译文写回 data', d1[0].text.startsWith('译文0:'), d1[0].text)
check('成功译文已落盘', countKeys() === 1, `${countKeys()} 条`)
check('首次提示标明来源', state.hints.some(h => h.text.includes('自有大模型')), JSON.stringify(state.hints))

// 页面重载：内存归零、磁盘保留
const diskSnapshot = st.keys()
  .filter(k => k.startsWith(PREFIX))
  .map(k => [k, st.raw(k)])
check('重载前磁盘确有缓存', diskSnapshot.length === 1)
check('clear 同时清掉内存与磁盘', bCache.clear() === 1 && countKeys() === 0)
diskSnapshot.forEach(([k, v]) => st._map.set(k, v))

const t2 = await fx.loadTranslation()
const d2 = makeData()
await t2.default(d2, NAME)
check('页面重载后模型调用次数不变（命中缓存）', state.llmCalls === 1, `${state.llmCalls} 次`)
check('页面重载后译文一致', d2[0].text === d1[0].text && d2[1].text === d1[1].text, d2[0].text)
check('命中提示标明本地缓存', state.hints.some(h => h.text.includes('本地缓存')), JSON.stringify(state.hints))
const writesBeforeHit = st._state.writes
await t2.default(makeData(), NAME)
check('同一实例内重复调用不产生额外写入', st._state.writes === writesBeforeHit,
  `${st._state.writes - writesBeforeHit} 次`)

console.log('\n[接线：输入变化必须失效]')
let t = await reloadPage()
const callsBefore = state.llmCalls
await t.default(makeData().map(item => ({ ...item, text: item.text + '!' })), NAME)
check('原文变化 → 重新调用模型', state.llmCalls === callsBefore + 1)
state.model = 'model-b'
t = await reloadPage()
const callsBeforeModel = state.llmCalls
await t.default(makeData(), NAME)
check('模型变化 → 重新调用模型', state.llmCalls === callsBeforeModel + 1)
state.model = 'model-a'
state.apiKey = 'sk-rotated'
t = await reloadPage()
const callsBeforeKey = state.llmCalls
await t.default(makeData(), NAME)
check('仅换 apiKey → 仍命中缓存', state.llmCalls === callsBeforeKey)

console.log('\n[接线：引擎顺序（自有 LLM 优先，彩云最后兜底）]')
state.order.length = 0
t = await reloadPage()
await t.default(makeData(), freshName())
check('默认：自有 LLM 成功时彩云完全不被调用',
  state.order.join(',') === 'llm', state.order.join(','))

state.llmFails = true
state.caiyunFails = false
state.order.length = 0
t = await reloadPage()
const dCaiyun = makeData()
check('LLM 失败后彩云兜底返回成功', await t.default(dCaiyun, freshName()) === true)
check('调用顺序为 llm → caiyun', state.order.join(',') === 'llm,caiyun', state.order.join(','))
check('彩云译文写回 data', dCaiyun[0].text.startsWith('CY:'), dCaiyun[0].text)
check('彩云成功提示标明来源', state.hints.some(h => h.text.includes('彩云小译')))

state.llmEnabled = false
state.order.length = 0
t = await reloadPage()
await t.default(makeData(), freshName())
check('自有 LLM 未启用时直接走彩云', state.order.join(',') === 'caiyun', state.order.join(','))
state.llmEnabled = true
state.llmFails = false
state.caiyunFails = true

state.order.length = 0
t = await reloadPage()
await t.default(makeData(), freshName(), false, false, { engines: ['caiyun'] })
check('engines=[caiyun] 不调用自有模型', state.order.join(',') === 'caiyun', state.order.join(','))

// 上游 manifest 的 trans_api 不该关掉本地配置的模型
fetchInfo.data.trans_api = 'something-else'
state.order.length = 0
t = await reloadPage()
const dDecoupled = makeData()
check('trans_api 非 caiyun 时自有 LLM 仍可用', await t.default(dDecoupled, freshName()) === true)
check('且只调用了自有模型', state.order.join(',') === 'llm', state.order.join(','))
fetchInfo.data.trans_api = 'caiyun'

console.log('\n[接线：失败时静默、不写回、不弹提示]')
state.llmFails = true
t = await reloadPage()
const dFail = makeData()
const hintsBeforeFail = state.hints.length
const keysBeforeFail = countKeys()
const okFail = await t.default(dFail, freshName(), false, false, {
  engines: ['llm'], silentOnFail: true
})
check('silentOnFail 失败返回 false', okFail === false)
check('失败时不写回 data', dFail[0].text === 'こんにちは', dFail[0].text)
check('失败时不弹提示', state.hints.length === hintsBeforeFail)
check('失败结果不入缓存', countKeys() === keysBeforeFail)
state.llmFails = false

console.log('\n[接线：不该写缓存的场景]')
state.llmFails = true
state.caiyunFails = false
let before = countKeys()
t = await reloadPage()
await t.default(makeData(), freshName())
check('彩云成功不写缓存', countKeys() === before, `${countKeys() - before} 条新增`)

state.caiyunFails = true
before = countKeys()
t = await reloadPage()
await t.default(makeData(), freshName())
check('全部引擎失败不写缓存', countKeys() === before, `${countKeys() - before} 条新增`)
state.llmFails = false

config.dev = true
before = countKeys()
t = await reloadPage()
await t.default(makeData(), freshName())
check('dev 构建不写缓存', countKeys() === before, `${countKeys() - before} 条新增`)
config.dev = false

config.auto = 'off'
before = countKeys()
const callsBeforeOff = state.llmCalls
t = await reloadPage()
await t.default(makeData(), freshName(), false, true)
check('关闭机翻不写缓存', countKeys() === before, `${countKeys() - before} 条新增`)
check('关闭机翻不调用模型', state.llmCalls === callsBeforeOff)
config.auto = 'on'

console.log('\n[接线：手动清除后重新翻译]')
const manuallyRemoved = bCache.clear()
check('清除返回缓存条数', manuallyRemoved > 0, `${manuallyRemoved} 条`)
check('清除后本层键为空', countKeys() === 0)
const callsBeforeManual = state.llmCalls
t = await fx.loadTranslation()
await t.default(makeData(), NAME)
check('清除后同一段剧情重新调用模型', state.llmCalls === callsBeforeManual + 1,
  `${callsBeforeManual} → ${state.llmCalls}`)
check('重新翻译后缓存再次落盘', countKeys() === 1, `${countKeys()} 条`)

console.log('\n[接线：同页不刷新（SPA）时内存缓存不得误命中]')
bCache.clear()
state.model = 'model-a'
state.llmEnabled = true
state.llmFails = false
state.caiyunFails = true
const tSame = await fx.loadTranslation()
const SAME = 'same-page-story.json'
const callsSame0 = state.llmCalls
await tSame.default(makeData(), SAME)
check('同页首次翻译调用模型', state.llmCalls === callsSame0 + 1)

// ① 不刷新切换模型：内存缓存只以 storyKey 为键时会直接返回旧模型译文
state.model = 'model-b'
state.order.length = 0
const callsSame1 = state.llmCalls
await tSame.default(makeData(), SAME)
check('同页切换模型 → 重新调用模型', state.llmCalls === callsSame1 + 1,
  `${callsSame1} → ${state.llmCalls}`)
check('同页切换模型时只走自有 LLM', state.order.join(',') === 'llm', state.order.join(','))

// ② 不刷新改原文
state.model = 'model-a'
state.order.length = 0
const callsSame2 = state.llmCalls
await tSame.default(makeData().map(item => ({ ...item, text: item.text + '!' })), SAME)
check('同页改原文 → 重新调用模型', state.llmCalls === callsSame2 + 1)

// ③ 彩云成功后再启用自有 LLM，engines:['llm'] 不得命中彩云内存结果
state.llmFails = true
state.caiyunFails = false
const CAIYUN_SAME = 'same-page-caiyun.json'
state.order.length = 0
await tSame.default(makeData(), CAIYUN_SAME)
check('彩云兜底成功并写入 data', state.order.join(',') === 'llm,caiyun', state.order.join(','))
state.llmFails = false
state.caiyunFails = true
state.order.length = 0
const callsSame3 = state.llmCalls
const dSameLlm = makeData()
check('engines=[llm] 返回成功', await tSame.default(dSameLlm, CAIYUN_SAME, false, false, { engines: ['llm'] }) === true)
check('彩云结果不串扰自有 LLM 层', state.llmCalls === callsSame3 + 1,
  `${callsSame3} → ${state.llmCalls}`)
check('译文来自自有大模型', dSameLlm[0].text.startsWith('译文0:'), dSameLlm[0].text)

console.log('\n[接线：取消启用自有 LLM 后不命中旧缓存，dev 下两级缓存都跳过]')
bCache.clear()
const tEnabled = await fx.loadTranslation()
const DISABLED = 'disabled-story.json'
await tEnabled.default(makeData(), DISABLED)
const keysDisabled = countKeys()
check('自有 LLM 译文已落盘', keysDisabled === 1, `${keysDisabled} 条`)
state.llmEnabled = false
state.caiyunFails = false
state.order.length = 0
const dDisabled = makeData()
await tEnabled.default(dDisabled, DISABLED)
check('禁用后不命中旧的本地缓存', state.order.join(',') === 'caiyun', state.order.join(','))
check('禁用后译文来自彩云', dDisabled[0].text.startsWith('CY:'), dDisabled[0].text)
check('禁用后缓存条数不变', countKeys() === keysDisabled)

state.llmEnabled = true
state.caiyunFails = true
config.dev = true
state.order.length = 0
const callsDev = state.llmCalls
await tEnabled.default(makeData(), DISABLED)
check('dev 下既不读磁盘也不读内存缓存', state.llmCalls === callsDev + 1)
config.dev = false

console.log('\n[接线：含空白 / 仅换行台词的剧情可以缓存]')
bCache.clear()
const BLANK_NAME = 'blank-line-story.json'
const makeBlankData = () => [
  { text: 'こんにちは', speaker: '' },
  { text: '\n', speaker: '' },
  { text: 'ありがとう', speaker: '' }
]
const tBlank = await fx.loadTranslation()
const beforeBlank = countKeys()
check('含空白台词的剧情翻译成功', await tBlank.default(makeBlankData(), BLANK_NAME) === true)
check('含空白台词的剧情成功落盘', countKeys() === beforeBlank + 1, `${countKeys()} 条`)
const tBlank2 = await reloadPage()
const callsBlank = state.llmCalls
await tBlank2.default(makeBlankData(), BLANK_NAME)
check('重载后仍命中缓存，不重复调用模型', state.llmCalls === callsBlank)

console.log('\n[接线：云端优先，旧的本地 LLM 缓存不截胡]')
bCache.clear()
const CLOUD_A = 'cloud-priority-a.json'
const tPrior = await fx.loadTranslation()
await tPrior.default(makeData(), CLOUD_A)
check('先跑一次本地 LLM 并写入本地缓存', countKeys() === 1, `${countKeys()} 条`)

const cloudCallsA = []
state.llmCalls = 0
const dataA = makeData()
const okA = await tPrior.default(dataA, CLOUD_A, false, false, {
  cloud: { enabled: true, allowLocal: false, allowTranslate: true, allowUpstream: true },
  translateCloud: async (name, rows) => {
    cloudCallsA.push(rows.length)
    return rows.map(r => 'CLOUD:' + r.text)
  }
})
check('云端 + allowLocal=false 时命中云端', okA === true && dataA[0].text === 'CLOUD:こんにちは', dataA[0] && dataA[0].text)
check('云端开启且关闭回退时不误用旧的本地 LLM 缓存', state.llmCalls === 0, `llmCalls=${state.llmCalls}`)
check('云端只发起一次请求', cloudCallsA.length === 1)

bCache.clear()
const CLOUD_B = 'cloud-priority-b.json'
const tFallback = await fx.loadTranslation()
await tFallback.default(makeData(), CLOUD_B)
const cloudCallsB = []
state.llmCalls = 0
const dataB = makeData()
const okB = await tFallback.default(dataB, CLOUD_B, false, false, {
  cloud: { enabled: true, allowLocal: true, allowTranslate: true, allowUpstream: true },
  translateCloud: async (name, rows) => {
    cloudCallsB.push(1)
    return rows.map(r => 'CLOUD:' + r.text)
  }
})
check('allowLocal=true 时本地缓存仍可作为回退', okB === true && dataB[0].text === '译文0:こんにちは', dataB[0] && dataB[0].text)
check('回退命中本地缓存时不请求云端', cloudCallsB.length === 0)
check('回退命中本地缓存时不再调用模型', state.llmCalls === 0, `llmCalls=${state.llmCalls}`)

console.log('\n[接线：云端提示带模型型号]')
bCache.clear()
const hintText = () => (state.hints[state.hints.length - 1] || {}).text || ''
const makeThree = () => [{ text: 'あ', speaker: '' }, { text: 'い', speaker: '' }, { text: 'う', speaker: '' }]
const withModels = (list, models) => Object.assign(list.slice(), { models })
const runCloud = async (name, response, data = makeData(), options = {}) => {
  state.hints = []
  const t = await fx.loadTranslation()
  const calls = []
  const ok = await t.default(data, name, false, false, Object.assign({
    cloud: { enabled: true, allowLocal: false, allowTranslate: true, allowUpstream: true },
    translateCloud: async () => { calls.push(1); return response }
  }, options))
  return { ok, data, calls, hint: hintText() }
}

const one = await runCloud('hint-single.json', withModels(['C1', 'C2'], ['MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash']))
check('单模型提示带型号', one.hint === '私人云端译文（MiniMax-M3.1-Flash）', one.hint)

const mixed = await runCloud('hint-mixed.json',
  withModels(['C1', 'C2', 'C3'], ['hy4-flash', 'MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash']),
  makeThree())
check('混合模型按频次主模型在前',
  mixed.hint === '私人云端译文（MiniMax-M3.1-Flash + hy4-flash）', mixed.hint)

const partial = await runCloud('hint-partial.json', withModels([null, 'C2'], ['MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash']))
check('部分命中提示带型号',
  partial.hint === '云端部分命中（MiniMax-M3.1-Flash）：1 句保留原文', partial.hint)

state.llmEnabled = true
const both = await runCloud('hint-both.json', withModels([null, 'C2'], ['MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash']), makeData(),
  { cloud: { enabled: true, allowLocal: true, allowTranslate: true, allowUpstream: true } })
check('云端+本地补译带双方型号',
  both.hint === '私人云端（MiniMax-M3.1-Flash）与本地 LLM（model-a）补译', both.hint)

const bare = await runCloud('hint-bare.json', ['C1', 'C2'])
check('服务端未返回 models 时退回旧文案', bare.hint === '私人云端译文', bare.hint)

// 二次进入：本地缓存命中，提示保留型号且不再请求云端
const beforeLlm = state.llmCalls
const again = await runCloud('hint-single.json', withModels(['ZZ', 'ZZ'], ['wrong-model']))
check('二次进入命中本地缓存', again.calls.length === 0)
check('命中缓存后提示仍带型号', again.hint.includes('MiniMax-M3.1-Flash'), again.hint)
check('二次进入不再调用模型', state.llmCalls === beforeLlm, `llmCalls=${state.llmCalls}`)

if (fails.length) {
  console.log(`\n失败 ${fails.length} 项：${fails.join(' / ')}`)
  process.exit(1)
}
console.log('\n全部通过')
