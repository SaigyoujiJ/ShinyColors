/**
 * 本地数据缓存（src/store/index.js）的行为回归测试。
 *
 * 覆盖：全新安装、值键与 hash 键分离、hash 失配、版本升级清空、旧单值缓存迁移、
 * 迁移失败回滚、索引损坏清理孤儿值、值写入超限、索引写入超限回滚、不缓存空值、
 * 无 manifest hash 的键永不缓存、累计写入量。
 *
 * 全部为行为断言，不含对源码文本或压缩产物的正则匹配，重构不会误报。
 * 运行：node script/verify-local-data.mjs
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

/* ---------- 把被测模块连同桩依赖复制到临时目录 ---------- */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-local-data-'))
fs.mkdirSync(path.join(dir, 'src/store'), { recursive: true })
fs.mkdirSync(path.join(dir, 'src/utils'), { recursive: true })

let source = fs.readFileSync(path.join(root, 'src/store/index.js'), 'utf8')
source = source.replace("from '../config'", "from '../config.js'")
  .replace("from '../utils/fetch'", "from '../utils/fetch.js'")
  .replace("from '../utils/'", "from '../utils/index.js'")
  .replace("from '../utils/parseCsv'", "from '../utils/parseCsv.js'")
  .replace("from '../utils/sortWords'", "from '../utils/sortWords.js'")
fs.writeFileSync(path.join(dir, 'src/store/index.js'), source)

const HASHES = { 'name.csv': 'h1', 'type-text.csv': 'h2', 'story.json': 'h3', 'picture.json': 'h4' }
fs.writeFileSync(path.join(dir, 'src/config.js'),
  `export default { version: '1.13.0', hashes: ${JSON.stringify(HASHES)}, cacheTime: 60, origin: 'https://x' }`)
fs.writeFileSync(path.join(dir, 'src/utils/fetch.js'), `
export const getHash = Promise.resolve({ version: '1.13.0', hashes: ${JSON.stringify(HASHES)} })
export default async (p) => 'FETCHED:' + p
`)
fs.writeFileSync(path.join(dir, 'src/utils/index.js'), `
export const isNewVersion = (n = '0.0.0', o = '0.0.0') => {
  const a = n.split('.').map(s => parseInt(s, 10))
  const b = o.split('.').map(s => parseInt(s, 10))
  let isNew = false
  for (let i = 0; i < a.length; i++) { if ((a[i] || 0) > (b[i] || 0)) isNew = true }
  return isNew
}
export const trimWrap = (s) => s == null ? '' : String(s)
export const restoreSpace = (s) => s
`)
fs.writeFileSync(path.join(dir, 'src/utils/parseCsv.js'), `export default (s) => [{ raw: s }]`)
fs.writeFileSync(path.join(dir, 'src/utils/sortWords.js'), `export default (l) => l`)

/* ---------- localStorage 桩：支持配额上限与按 key 注入写入失败 ---------- */
let store = new Map()
let quota = Infinity
let failOn = null
globalThis.localStorage = {
  get length () { return store.size },
  key (i) { return [...store.keys()][i] },
  getItem (k) { return store.has(k) ? store.get(k) : null },
  removeItem (k) { store.delete(k) },
  setItem (k, v) {
    if (failOn && k === failOn) throw new Error('QuotaExceededError')
    const size = [...store.entries()].reduce((s, [kk, vv]) => s + kk.length + String(vv).length, 0)
      + k.length + String(v).length
    if (size > quota) throw new Error('QuotaExceededError')
    store.set(k, String(v))
  }
}
const reset = () => { store = new Map(); quota = Infinity; failOn = null }
const keys = () => [...store.keys()].sort()

globalThis.ENVIRONMENT = ''

// 每次都重新 import，拿到全新的模块级 index 缓存
const load = () => import(pathToFileURL(path.join(dir, 'src/store/index.js')).href + '?t=' + Math.random())

const INDEX = 'sczh:data:index'

// 被测模块在错误路径上会 console.error，桩的 setItem 也会抛错。
// 这里静音以免测试输出看起来像崩溃，末尾统一核对错误确实被记录。
const loggedErrors = []
console.error = (...args) => { loggedErrors.push(args.map(String).join(' ')) }

console.log('[全新安装]')
reset()
let m = await load()
check('空缓存读取返回 false', (await m.getLocalData('name')) === false)
check('空缓存不产生任何键', keys().length === 0, keys().join(',') || '(空)')
m.setLocalData('name', 'NAME_CSV')
check('值写入独立键', store.get('sczh:data:name') === 'NAME_CSV')
check('索引记录 hash', JSON.parse(store.get(INDEX)).hashes['name.csv'] === 'h1')
check('再次读取命中缓存', (await m.getLocalData('name')) === 'NAME_CSV')

console.log('\n[值键与 hash 键分离]')
reset()
m = await load()
m.setLocalData('type-text', 'TT')
check('值键用原始 type（不补扩展名）', store.has('sczh:data:type-text'))
check('hash 键用补全后的 type.csv', JSON.parse(store.get(INDEX)).hashes['type-text.csv'] === 'h2')

console.log('\n[hash 失配]')
reset()
m = await load()
m.setLocalData('name', 'OLD')
store.set(INDEX, JSON.stringify({ version: '1.13.0', hashes: { 'name.csv': 'STALE' } }))
m = await load()
check('hash 失配返回 false', (await m.getLocalData('name')) === false)

console.log('\n[版本升级清空]')
reset()
m = await load()
m.setLocalData('name', 'OLD')
store.set(INDEX, JSON.stringify({ version: '1.12.0', hashes: { 'name.csv': 'h1' } }))
m = await load()
check('版本较旧返回 false', (await m.getLocalData('name')) === false)
check('旧数据已清空', keys().length === 0, keys().join(',') || '(空)')

console.log('\n[旧单值缓存迁移]')
reset()
store.set('sczh:data', JSON.stringify({
  version: '1.13.0',
  hashes: { 'name.csv': 'h1', 'type-text.csv': 'h2' },
  name: 'LEGACY_NAME',
  'type-text': 'LEGACY_TT'
}))
m = await load()
check('迁移后读取命中', (await m.getLocalData('name')) === 'LEGACY_NAME')
check('迁移后每文件独立键', store.get('sczh:data:type-text') === 'LEGACY_TT')
check('旧单值键已删除', !store.has('sczh:data'))
check('迁移不产生多余键',
  keys().join(',') === 'sczh:data:index,sczh:data:name,sczh:data:type-text', keys().join(','))

console.log('\n[迁移中途失败 → 整体回滚并释放旧值]')
reset()
store.set('sczh:data', JSON.stringify({
  version: '1.13.0',
  hashes: { 'name.csv': 'h1' },
  name: 'LEGACY_NAME',
  'type-text': 'LEGACY_TT'
}))
failOn = 'sczh:data:type-text'
m = await load()
check('迁移失败后不返回脏数据', (await m.getLocalData('name')) === false)
check('迁移失败后无残留半迁移键', !keys().some(k => k.startsWith('sczh:data:')), keys().join(',') || '(空)')
check('旧单值已释放（不再白占配额）', !store.has('sczh:data'))
failOn = null

console.log('\n[索引损坏 → 清理孤儿值]')
reset()
store.set(INDEX, '{ not json')
store.set('sczh:data:name', 'ORPHAN')
m = await load()
check('损坏索引不导致读取脏数据', (await m.getLocalData('name')) === false)
check('孤儿值键已清理', !store.has('sczh:data:name'), keys().join(',') || '(空)')

console.log('\n[配额超限]')
reset()
m = await load()
m.setLocalData('name', 'A'.repeat(100))
quota = 200
check('值写入超限返回 false', m.setLocalData('type-text', 'B'.repeat(500)) === false)
check('值写入超限不污染索引', JSON.parse(store.get(INDEX)).hashes['type-text.csv'] === undefined)
quota = Infinity

reset()
m = await load()
m.setLocalData('name', 'A'.repeat(100))
failOn = INDEX
check('索引写入超限返回 false', m.setLocalData('type-text', 'TT') === false)
check('索引写入超限后回滚值键', !store.has('sczh:data:type-text'))
check('索引写入超限后已有数据仍可读', (await m.getLocalData('name')) === 'A'.repeat(100))
failOn = null

console.log('\n[不缓存空值]')
reset()
m = await load()
check('undefined 不写入', m.setLocalData('name', undefined) === false && !store.has('sczh:data:name'))
check('null 不写入', m.setLocalData('name', null) === false && !store.has('sczh:data:name'))

console.log('\n[无 manifest hash 的键永不缓存（与旧行为一致）]')
reset()
m = await load()
check('读取返回 false', (await m.getLocalData('story-ai.json')) === false)
m.setLocalData('story-ai.json', '[]')
check('不记录 hash', JSON.parse(store.get(INDEX)).hashes['story-ai.json'] === undefined)
check('下次仍返回 false', (await m.getLocalData('story-ai.json')) === false)

console.log('\n[累计写入量]')
reset()
m = await load()
const sizes = [18700, 756, 3015, 3029, 239365, 11303, 377490, 2723, 390, 13567,
  8451, 836, 3577, 2491, 2279, 2960, 3883, 11322, 27205, 1201, 158]
let cumNew = 0
sizes.forEach((sz, i) => {
  const before = [...store.values()].reduce((s, v) => s + v.length, 0)
  m.setLocalData('f' + i, 'x'.repeat(sz))
  cumNew += [...store.values()].reduce((s, v) => s + v.length, 0) - before
})
let cumOld = 0
let acc = 0
sizes.forEach(sz => { acc += sz; cumOld += acc })
console.log(`  旧实现累计 JSON.stringify ≈ ${(cumOld / 1048576).toFixed(2)} MB`)
console.log(`  新实现累计写入增量       ≈ ${(cumNew / 1048576).toFixed(2)} MB`)
check('新实现写入量低于旧实现的 25%', cumNew < cumOld * 0.25, `${(cumNew / cumOld * 100).toFixed(1)}%`)

console.log('\n[错误路径日志]')
check('索引损坏 / 配额超限均已记录错误', loggedErrors.length >= 3, `${loggedErrors.length} 条`)

if (fails.length) {
  console.log(`\n失败 ${fails.length} 项：${fails.join(' / ')}`)
  process.exit(1)
}
console.log('\n全部通过')
