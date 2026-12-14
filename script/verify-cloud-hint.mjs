/**
 * 云端译文提示带模型型号：纯函数（排序/文案）+ translateCloud 的 models 收集。
 * 运行：node script/verify-cloud-hint.mjs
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

// 真实 cloudStory.js 内部用无扩展名导入，Node ESM 直接加载会失败；
// 复制到 fixture 并把相对导入补成 .js 后再测（与其它测试同一手法）。
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-cloudhint-'))
fs.mkdirSync(path.join(dir, 'src/utils'), { recursive: true })
const w = (rel, body) => fs.writeFileSync(path.join(dir, rel), body)
w('package.json', '{"type":"module"}')
w('src/utils/cloudStory.js', addJsExt(fs.readFileSync(path.join(root, 'src/utils/cloudStory.js'), 'utf8')))
w('src/utils/cloud.js', `
export const cloudConfig = () => globalThis.cloudCfg ?? { enabled: true, allowTranslate: true }
export const cloudRequest = (p, body) => globalThis.cloudReq(p, body)
`)
const cloudStory = await import(`${pathToFileURL(path.join(dir, 'src/utils/cloudStory.js')).href}?t=${Date.now()}`)
const { summarizeCloudModels, formatCloudHint } = cloudStory

// ---------------------------------------------------------------- A. 纯函数

console.log('\n[模型汇总]')
check('单模型原样返回', summarizeCloudModels(['MiniMax-M3.1-Flash', null]) === 'MiniMax-M3.1-Flash')
check('按出现次数降序', summarizeCloudModels(['hy4-flash', 'MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash']) === 'MiniMax-M3.1-Flash + hy4-flash')
check('同频按首次出现顺序', summarizeCloudModels(['b-model', 'a-model']) === 'b-model + a-model')
check('空值与空白被过滤', summarizeCloudModels([null, '', '  ', undefined]) === '')
check('非数组安全返回空串', summarizeCloudModels(null) === '')
check('去重后仍保留主模型在前', summarizeCloudModels(['x', 'x', 'y', 'y', 'x']) === 'x + y')

console.log('\n[提示文案]')
check('全量命中带型号',
  formatCloudHint({ models: ['MiniMax-M3.1-Flash'], usedLocal: false, remaining: 0 }) === '私人云端译文（MiniMax-M3.1-Flash）')
check('无型号退回旧文案',
  formatCloudHint({ models: [], usedLocal: false, remaining: 0 }) === '私人云端译文')
check('云端+本地补译带双方型号',
  formatCloudHint({ models: ['MiniMax-M3.1-Flash'], usedLocal: true, localModel: 'hy4-flash' }) ===
  '私人云端（MiniMax-M3.1-Flash）与本地 LLM（hy4-flash）补译')
check('云端+本地补译无云端型号',
  formatCloudHint({ models: [], usedLocal: true, localModel: 'hy4-flash' }) === '云端与本地 LLM（hy4-flash）补译')
check('云端+本地补译无本地型号',
  formatCloudHint({ models: [], usedLocal: true }) === '云端与本地 LLM补译')
check('部分命中带型号与问题',
  formatCloudHint({ models: ['MiniMax-M3.1-Flash'], remaining: 3, issue: '第 2 批模型输出格式异常' }) ===
  '云端部分命中（MiniMax-M3.1-Flash）：3 句保留原文（第 2 批模型输出格式异常）')
check('部分命中无型号',
  formatCloudHint({ models: [], remaining: 3 }) === '云端部分命中：3 句保留原文')
check('remaining 传数组按长度计',
  formatCloudHint({ models: [], remaining: [1, 2] }) === '云端部分命中：2 句保留原文')

// ------------------------------------------------- B. translateCloud 收集模型
const rows = [
  { id: '1:text', name: '愛依', text: 'おはよう' },
  { id: '2:text', name: '円香', text: 'おはよう' },
  { id: '3:text', name: '', text: '朝になった。' }
]
const run = async (response) => {
  globalThis.cloudCfg = { enabled: true, allowTranslate: true }
  globalThis.cloudReq = async () => response
  return cloudStory.translateCloud('story.json', rows.map(r => ({ ...r })), { allowTranslate: true }, () => {}, () => {})
}

console.log('\n[translateCloud 收集逐行模型]')
const mixed = await run({
  translations: ['A', 'B', 'C'],
  models: ['hy4-flash', 'MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash']
})
check('返回的仍是数组', Array.isArray(mixed))
check('模型数组与 rows 等长', Array.isArray(mixed.models) && mixed.models.length === 3)
check('按行记录模型', mixed.models.join(',') === 'hy4-flash,MiniMax-M3.1-Flash,MiniMax-M3.1-Flash')
check('汇总按频次主模型在前', summarizeCloudModels(mixed.models) === 'MiniMax-M3.1-Flash + hy4-flash')

const noModels = await run({ translations: ['A', 'B', 'C'] })
check('服务端不返回 models 时全为 null', noModels.models.every(m => m === null))
check('无 models 时汇总为空串', summarizeCloudModels(noModels.models) === '')

const shortModels = await run({ translations: ['A', 'B', 'C'], models: ['hy4-flash'] })
check('models 长度不符时忽略', shortModels.models.every(m => m === null))

const blankModel = await run({ translations: ['A', 'B', 'C'], models: ['  ', 'hy4-flash', null] })
check('空白模型名被过滤', blankModel.models[0] === null && blankModel.models[1] === 'hy4-flash' && blankModel.models[2] === null)

if (fails.length) {
  console.log(`\n失败 ${fails.length} 项：${fails.join(' / ')}`)
  process.exit(1)
}
console.log('\n全部通过')
