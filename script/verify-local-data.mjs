/**
 * 本地数据缓存（src/store/index.js）的行为回归测试。
 *
 * 覆盖：全新安装、值键编入 hash、hash 变更、跨标签页 manifest 快照不一致、
 * 值写入失败不产生「hash 已更新」的中间态、版本升级清空、旧单值缓存迁移、
 * 迁移失败回滚、索引损坏清理孤儿值、值写入超限、索引写入超限、不缓存空值、
 * 无 manifest hash 的键永不缓存、脏缓存形状校验、累计写入字节数。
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

const INDEX = 'sczh:data:index'

const VOLUME_TYPES = Array.from({ length: 21 }, (_, i) => `f${i}`)
const HASHES = {
  'name.csv': 'h1',
  'type-text.csv': 'h2',
  'story.json': 'h3',
  'picture.json': 'h4'
}
VOLUME_TYPES.forEach((t, i) => { HASHES[`${t}.csv`] = `hv${i}` })

/**
 * 每个 fixture 目录是一份独立的「标签页」：自己的模块实例、自己的 manifest 快照。
 * 只有这样才能验证跨标签页行为——共享全局 manifest 的桩无法隔离两个标签页。
 */
const makeFixture = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-local-data-'))
  fs.mkdirSync(path.join(dir, 'src/store'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'src/utils'), { recursive: true })

  const source = fs.readFileSync(path.join(root, 'src/store/index.js'), 'utf8')
    .replace("from '../config'", "from '../config.js'")
    .replace("from '../utils/fetch'", "from '../utils/fetch.js'")
    .replace("from '../utils/'", "from '../utils/index.js'")
    .replace("from '../utils/parseCsv'", "from '../utils/parseCsv.js'")
    .replace("from '../utils/sortWords'", "from '../utils/sortWords.js'")
  fs.writeFileSync(path.join(dir, 'src/store/index.js'), source)

  // manifest 快照：可变的独立模块，config 与 getHash 都从它读
  fs.writeFileSync(path.join(dir, 'src/hashes.js'), `export default ${JSON.stringify(HASHES)}`)
  fs.writeFileSync(path.join(dir, 'src/config.js'), `
import hashes from './hashes.js'
const config = { version: '1.13.0', cacheTime: 60, origin: 'https://x' }
Object.defineProperty(config, 'hashes', { get: () => hashes })
export default config
`)
  fs.writeFileSync(path.join(dir, 'src/utils/fetch.js'), `
import hashes from '../hashes.js'
export const getHash = {
  then: (resolve, reject) => Promise.resolve({ version: '1.13.0', hashes }).then(resolve, reject)
}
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

  return {
    dir,
    // 每次都重新 import，拿到全新的模块级 index 缓存（模拟页面重载）
    load: () => import(pathToFileURL(path.join(dir, 'src/store/index.js')).href + '?t=' + Math.random()),
    hashes: async () => (await import(pathToFileURL(path.join(dir, 'src/hashes.js')).href)).default
  }
}

/* ---------- localStorage 桩：统计每次 setItem 传入的字节数 ---------- */
let store = new Map()
let quota = Infinity
let failOn = null
let writtenBytes = 0
let writeCalls = 0
globalThis.localStorage = {
  get length () { return store.size },
  key (i) { return [...store.keys()][i] },
  getItem (k) { return store.has(k) ? store.get(k) : null },
  removeItem (k) { store.delete(k) },
  setItem (k, v) {
    // 统计「传入 setItem 的字节数」而不是「存储总体积的增量」：
    // 后者等价于最终缓存总体积，即使每次插入都重写全部既有值也会通过，
    // 无法捕获本测试要防范的 O(N²) 回归。
    writtenBytes += k.length + String(v).length
    writeCalls++
    if (failOn && k === failOn) throw new Error('QuotaExceededError')
    const size = [...store.entries()].reduce((s, [kk, vv]) => s + kk.length + String(vv).length, 0)
      + k.length + String(v).length
    if (size > quota) throw new Error('QuotaExceededError')
    store.set(k, String(v))
  }
}
const reset = () => {
  store = new Map()
  quota = Infinity
  failOn = null
  writtenBytes = 0
  writeCalls = 0
}
const keys = () => [...store.keys()].sort()

globalThis.ENVIRONMENT = ''

// 被测模块在错误路径上会 console.error，桩的 setItem 也会抛错。
// 这里静音以免测试输出看起来像崩溃，末尾统一核对错误确实被记录。
const loggedErrors = []
console.error = (...args) => { loggedErrors.push(args.map(String).join(' ')) }

console.log('[全新安装]')
reset()
let fx = makeFixture()
let m = await fx.load()
check('空缓存读取返回 false', (await m.getLocalData('name')) === false)
check('空缓存不产生任何键', keys().length === 0, keys().join(',') || '(空)')
check('值写入返回 true', m.setLocalData('name', 'NAME_CSV') === true)
check('值键编入 manifest hash', store.get('sczh:data:name@h1') === 'NAME_CSV', keys().join(','))
check('索引只存 version', store.get(INDEX) === JSON.stringify({ version: '1.13.0' }), store.get(INDEX))
check('再次读取命中缓存', (await m.getLocalData('name')) === 'NAME_CSV')

console.log('\n[值键用原始 type、hash 键补全扩展名]')
reset()
fx = makeFixture()
m = await fx.load()
m.setLocalData('type-text', 'TT')
check('值键不补扩展名', store.has('sczh:data:type-text@h2'), keys().join(','))
check('hash 取自补全后的 type.csv', store.get('sczh:data:type-text@h2') === 'TT')

console.log('\n[manifest hash 变更]')
reset()
fx = makeFixture()
m = await fx.load()
m.setLocalData('name', 'OLD')
;(await fx.hashes())['name.csv'] = 'h1b'
check('新 hash 下读取返回 false', (await m.getLocalData('name')) === false)
m.setLocalData('name', 'NEW')
check('写入落到新 hash 的键', store.get('sczh:data:name@h1b') === 'NEW')
check('旧 hash 的键已清理', !store.has('sczh:data:name@h1'), keys().join(','))
check('读取拿到新值', (await m.getLocalData('name')) === 'NEW')

console.log('\n[跨标签页 manifest 快照不一致]')
reset()
const fxA = makeFixture()
const fxB = makeFixture()
const tabA = await fxA.load()
tabA.setLocalData('name', 'FROM_A')
// 标签页 B 持有更新后的 manifest 快照，为另一个 hash 写入自己的键
;(await fxB.hashes())['name.csv'] = 'h1b'
const tabB = await fxB.load()
tabB.setLocalData('name', 'FROM_B')
// 核心不变式：A 绝不读到 B 为另一个 hash 写入的值。
// B 写入时会清掉 A 的旧 hash 键（否则每次数据更新都会泄漏一份全量数据），
// 所以 A 读到 miss 而不是自己的值——代价是多下载一次，换来不返回错配数据。
const readA = await tabA.getLocalData('name')
check('A 不会读到 B 为其它 hash 写入的值', readA !== 'FROM_B', `读到 ${JSON.stringify(readA)}`)
check('B 读到自己的值', (await tabB.getLocalData('name')) === 'FROM_B')
// A 重新拉取后写回自己的键，缓存恢复正常
tabA.setLocalData('name', 'FROM_A2')
check('A 重新写入后恢复自己的缓存', (await tabA.getLocalData('name')) === 'FROM_A2')

console.log('\n[值写入失败不产生「hash 已更新」的中间态]')
reset()
fx = makeFixture()
m = await fx.load()
m.setLocalData('name', 'OLD')
;(await fx.hashes())['name.csv'] = 'h1b'
check('新 hash 下读取返回 false', (await m.getLocalData('name')) === false)
quota = 200
check('新值写入超限返回 false', m.setLocalData('name', 'B'.repeat(500)) === false)
quota = Infinity
// 另一个文件写入成功——旧实现会顺带把索引里的新 hash 持久化，导致重载后返回过期数据
m.setLocalData('type-text', 'TT')
m = await fx.load()
check('重载后仍返回 false（不会把旧值当成新 hash 的值）', (await m.getLocalData('name')) === false)

console.log('\n[版本升级清空]')
reset()
fx = makeFixture()
m = await fx.load()
m.setLocalData('name', 'OLD')
store.set(INDEX, JSON.stringify({ version: '1.12.0' }))
m = await fx.load()
check('版本较旧返回 false', (await m.getLocalData('name')) === false)
check('旧数据已清空', keys().length === 0, keys().join(',') || '(空)')

console.log('\n[旧单值缓存迁移]')
reset()
fx = makeFixture()
store.set('sczh:data', JSON.stringify({
  version: '1.13.0',
  // 旧实现的 hashes 只含 manifest 里存在的键，story-ai.json 不在其中
  hashes: { 'name.csv': 'h1', 'type-text.csv': 'h2', 'broken.csv': 'hx' },
  name: 'LEGACY_NAME',
  'type-text': 'LEGACY_TT',
  // 无 manifest hash 的键：旧实现从未读到，不应迁移
  'story-ai.json': 'NEVER_READ',
  // 非字符串值：缓存已损坏，不应迁移
  broken: { not: 'a string' }
}))
m = await fx.load()
check('迁移后读取命中', (await m.getLocalData('name')) === 'LEGACY_NAME')
check('迁移后每文件独立键', store.get('sczh:data:type-text@h2') === 'LEGACY_TT')
check('旧单值键已删除', !store.has('sczh:data'))
check('无 hash 的键不迁移', !keys().some(k => k.includes('story-ai')), keys().join(','))
check('非字符串值不迁移', !keys().some(k => k.includes('broken')), keys().join(','))
check('迁移不产生多余键',
  keys().join(',') === 'sczh:data:index,sczh:data:name@h1,sczh:data:type-text@h2', keys().join(','))

console.log('\n[迁移中途失败 → 整体回滚并释放旧值]')
reset()
fx = makeFixture()
store.set('sczh:data', JSON.stringify({
  version: '1.13.0',
  hashes: { 'name.csv': 'h1', 'type-text.csv': 'h2' },
  name: 'LEGACY_NAME',
  'type-text': 'LEGACY_TT'
}))
failOn = 'sczh:data:type-text@h2'
m = await fx.load()
check('迁移失败后不返回脏数据', (await m.getLocalData('name')) === false)
check('迁移失败后无残留半迁移键', !keys().some(k => k.startsWith('sczh:data:')), keys().join(',') || '(空)')
check('旧单值已释放（不再白占配额）', !store.has('sczh:data'))
failOn = null

console.log('\n[索引损坏 → 清理孤儿值]')
reset()
fx = makeFixture()
store.set(INDEX, '{ not json')
store.set('sczh:data:name@h1', 'ORPHAN')
m = await fx.load()
check('损坏索引不导致读取脏数据', (await m.getLocalData('name')) === false)
check('孤儿值键已清理', !store.has('sczh:data:name@h1'), keys().join(',') || '(空)')

console.log('\n[配额超限]')
reset()
fx = makeFixture()
m = await fx.load()
m.setLocalData('name', 'A'.repeat(100))
quota = 200
check('值写入超限返回 false', m.setLocalData('type-text', 'B'.repeat(500)) === false)
check('值写入超限不留值键', !store.has('sczh:data:type-text@h2'), keys().join(','))
quota = Infinity

reset()
fx = makeFixture()
m = await fx.load()
failOn = INDEX
check('索引写入超限返回 false', m.setLocalData('type-text', 'TT') === false)
check('索引写入超限不写值键', !store.has('sczh:data:type-text@h2'), keys().join(','))
failOn = null

console.log('\n[不缓存空值]')
reset()
fx = makeFixture()
m = await fx.load()
check('undefined 不写入', m.setLocalData('name', undefined) === false && !store.has('sczh:data:name@h1'))
check('null 不写入', m.setLocalData('name', null) === false && !store.has('sczh:data:name@h1'))

console.log('\n[无 manifest hash 的键永不缓存（与旧行为一致）]')
reset()
fx = makeFixture()
m = await fx.load()
check('读取返回 false', (await m.getLocalData('story-ai.json')) === false)
check('写入返回 false', m.setLocalData('story-ai.json', '[]') === false)
check('不产生任何键', keys().length === 0, keys().join(',') || '(空)')
check('下次仍返回 false', (await m.getLocalData('story-ai.json')) === false)

console.log('\n[脏缓存形状校验]')
const { default: parseCachedMap } = await import(pathToFileURL(path.join(root, 'src/utils/parseCachedMap.js')).href)
check('上一版写入的 "{}" 被判为非法', parseCachedMap('{}') === null)
check('非法 JSON 被判为非法', parseCachedMap('{ not json') === null)
check('对象而非数组被判为非法', parseCachedMap('{"a":1}') === null)
check('空值被判为非法', parseCachedMap('') === null && parseCachedMap(false) === null && parseCachedMap(null) === null)
const good = parseCachedMap('[["a","1"],["b","2"]]')
check('键值对数组正常还原', good instanceof Map && good.get('a') === '1' && good.size === 2)

console.log('\n[累计写入字节数]')
reset()
fx = makeFixture()
m = await fx.load()
const sizes = [18700, 756, 3015, 3029, 239365, 11303, 377490, 2723, 390, 13567,
  8451, 836, 3577, 2491, 2279, 2960, 3883, 11322, 27205, 1201, 158]
sizes.forEach((sz, i) => m.setLocalData(VOLUME_TYPES[i], 'x'.repeat(sz)))
const cumNew = writtenBytes
let cumOld = 0
let acc = 0
sizes.forEach(sz => { acc += sz; cumOld += acc })
console.log(`  旧实现累计 JSON.stringify ≈ ${(cumOld / 1048576).toFixed(2)} MB`)
console.log(`  新实现累计 setItem 字节   ≈ ${(cumNew / 1048576).toFixed(2)} MB（${writeCalls} 次写入）`)
check('新实现写入量低于旧实现的 25%', cumNew < cumOld * 0.25, `${(cumNew / cumOld * 100).toFixed(1)}%`)
check('写入次数不超过文件数 + 索引（无全量重写）', writeCalls <= sizes.length + 1, `${writeCalls} 次 / ${sizes.length} 个文件`)

console.log('\n[错误路径日志]')
check('索引损坏 / 配额超限 / 迁移失败均已记录错误', loggedErrors.length >= 3, `${loggedErrors.length} 条`)

if (fails.length) {
  console.log(`\n失败 ${fails.length} 项：${fails.join(' / ')}`)
  process.exit(1)
}
console.log('\n全部通过')
