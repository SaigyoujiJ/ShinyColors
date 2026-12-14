/**
 * 开源版配置面板回归：链路摘要、ai_host 校验与编辑、机翻开关提示、面板纯净度。
 * 面板依赖 DOM 与构建期流程，这里做「纯函数行为 + 源码结构」双重校验。
 * 运行：node script/verify-llm-panel.mjs
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')

// 源码里的相对 import 不带扩展名（交给 rollup 解析），Node 直连需要补 .js，
// 因此把纯模块拷进临时 fixture 再导入。
const addJsExt = (src) => src.replace(/from ['"](\.\.?\/[^'"]+)['"]/g, (m, spec) =>
  `from '${spec.endsWith('.js') ? spec : spec + '.js'}'`)
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-panel-'))
fs.writeFileSync(path.join(fixture, 'package.json'), '{"type":"module"}')
for (const rel of ['aiHost.js', 'chainSummary.js']) {
  fs.writeFileSync(
    path.join(fixture, rel),
    addJsExt(fs.readFileSync(path.join(root, 'src/utils', rel), 'utf8'))
  )
}
const fails = []
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + detail : ''}`)
  if (!cond) fails.push(name)
}

const { describeChain } = await import(pathToFileURL(path.join(fixture, 'chainSummary.js')).href)
const { normalizeAiHost, DEFAULT_AI_HOST, isHttpHost, onAiHostChange, notifyAiHostChange } = await import(
  pathToFileURL(path.join(fixture, 'aiHost.js')).href
)

console.log('\n[当前生效链路摘要]')
const off = describeChain({ auto: 'off' })
check('机翻关闭时标记为未生效', off.active === false)
const full = describeChain({ auto: 'on', aiHost: DEFAULT_AI_HOST, llm: { enabled: true }, caiyun: true })
check('完整链路为 人工 → 预生成 AI → 自有 LLM → 彩云',
  full.text === '人工译文 → 预生成 AI → 自有 LLM → 彩云', full.text)
const noHost = describeChain({ auto: 'on', aiHost: '', llm: { enabled: true }, caiyun: true })
check('ai_host 为空时不出现预生成 AI',
  noHost.text === '人工译文 → 自有 LLM → 彩云', noHost.text)
const badHost = describeChain({ auto: 'on', aiHost: 'ai.imassc.page', llm: { enabled: false }, caiyun: false })
check('裸域名不算合法 ai_host', !badHost.text.includes('预生成 AI'), badHost.text)
const noLlm = describeChain({ auto: 'on', aiHost: DEFAULT_AI_HOST, llm: { enabled: false }, caiyun: false })
check('自有 LLM 未启用时不进链路',
  noLlm.text === '人工译文 → 预生成 AI', noLlm.text)
check('默认 AI 源为 ai.imassc.page', DEFAULT_AI_HOST === 'https://ai.imassc.page', DEFAULT_AI_HOST)

console.log('\n[ai_host 校验与规范化]')
check('留空恢复默认', normalizeAiHost('').value === DEFAULT_AI_HOST)
check('纯空白恢复默认', normalizeAiHost('   ').value === DEFAULT_AI_HOST)
check('去掉尾部斜杠', normalizeAiHost('https://example.com/').value === 'https://example.com')
check('去掉多个尾部斜杠', normalizeAiHost('https://example.com///').value === 'https://example.com')
check('首尾空白被裁剪', normalizeAiHost('  https://example.com  ').value === 'https://example.com')
check('http 也可接受', normalizeAiHost('http://example.com').value === 'http://example.com')
check('裸域名被拒绝', normalizeAiHost('example.com').ok === false)
check('ftp 协议被拒绝', normalizeAiHost('ftp://example.com').ok === false)
check('含空白被拒绝', normalizeAiHost('https://exa mple.com').ok === false)
check('isHttpHost 判定一致', isHttpHost('https://a.b') && !isHttpHost('a.b') && !isHttpHost(''))

console.log('\n[ai_host 变更订阅]')
{
  let fired = []
  const off1 = onAiHostChange((h) => fired.push(h))
  const off2 = onAiHostChange(() => { throw new Error('listener boom') })
  onAiHostChange('not-a-function')
  notifyAiHostChange('https://a.example')
  notifyAiHostChange('https://b.example')
  check('注册的回调收到每次通知', fired.length === 2 && fired[1] === 'https://b.example', JSON.stringify(fired))
  check('单个回调抛错不影响其他回调', fired.length === 2)
  off1()
  off2()
  notifyAiHostChange('https://c.example')
  check('退订后不再收到通知', fired.length === 2, JSON.stringify(fired))
  let again = 0
  const off3 = onAiHostChange(() => { again++ })
  notifyAiHostChange('https://d.example')
  off3()
  check('重新注册可再次收到通知', again === 1)
}
check('store/story.js 在模块初始化时注册清缓存回调',
  /onAiHostChange\(resetAIStoryCache\)/.test(read('src/store/story.js')))

console.log('\n[面板结构静态校验]')
const panel = read('src/utils/llmPanel.js')
check('面板复用独立链路摘要模块', panel.includes("from './chainSummary'"))
check('顶部渲染链路条与说明', panel.includes('当前生效链路'))
check('机翻关闭时展示提示与一键开启按钮',
  panel.includes('sczh-auto-warn') && panel.includes('sczh-auto-on'))
check('一键开启会写回开关并刷新链路',
  /config\.auto = 'on'/.test(panel) && panel.includes('saveConfig()') && panel.includes('renderChain()'))
check('提供 ai_host 输入与保存/恢复默认按钮',
  panel.includes('id="sczh-ai-host"') &&
  panel.includes('id="sczh-ai-host-save"') &&
  panel.includes('id="sczh-ai-host-reset"'))
check('ai_host 输入框有默认值占位', panel.includes('placeholder="https://ai.imassc.page"'))
check('展示当前 ai_host', /sczh-ai-host'\)\.value = config\.ai_host/.test(panel))

console.log('\n[ai_host 保存 / 重置行为]')
check('保存时写回 config.ai_host', panel.includes('config.ai_host = checked.value'))
check('保存时持久化配置', panel.includes('saveConfig()'))
check('保存时通过订阅通知清 AI 索引缓存', panel.includes('notifyAiHostChange('))
check('面板不反向导入 store/story（断开启动环）',
  !panel.includes("from '../store/story'") && !panel.includes('resetAIStoryCache'))
check('保存时刷新链路条', panel.includes('renderChain()'))
check('保存后提示清空本地译文缓存',
  panel.includes('AI 索引缓存已刷新') && panel.includes('清除本地译文缓存'))
check('恢复默认使用 DEFAULT_AI_HOST',
  panel.includes('applyAiHost(DEFAULT_AI_HOST)'))
check('校验失败时不写配置', /if \(!checked\.ok\) \{[\s\S]*?return false/.test(panel))

console.log('\n[高级设置与兜底区块]')
check('高级设置可折叠', panel.includes('<details id="sczh-llm-advanced"') && panel.includes('<summary>高级设置</summary>'))
check('保留批量行数与预设控件',
  panel.includes('sczh-llm-batch-preset') && panel.includes('sczh-llm-batch-size') &&
  panel.includes('setGlobal({ batchSize: value })'))
check('兜底与缓存区块存在',
  panel.includes('兜底与缓存') && panel.includes('sczh-llm-skip') && panel.includes('sczh-llm-clear-cache'))

console.log('\n[面板纯净度]')
check('不导入私人云端模块', !panel.includes("from './cloud") && !panel.includes('cloudStory'))
check('不含私人云端域名', !panel.includes('sc-api'))
check('不含云端配对相关标识', !panel.includes('getCloudDevice') && !panel.includes('pairCloud'))
check('不含 GM 存储 API', !panel.includes('GM_getValue') && !panel.includes('GM_setValue') && !panel.includes('GM_deleteValue'))
check('无任何 cloud 字样', !/cloud/i.test(panel))

console.log('\n[全仓库纯净度（src/ 与 script/）]')
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name)
  return e.isDirectory() ? walk(p) : [p]
})
const sources = [...walk(path.join(root, 'src')), ...walk(path.join(root, 'script'))]
  .filter((f) => /\.(js|mjs)$/.test(f))
  // 本测试自身会提到这些关键字（断言它们不存在），跳过它自己
  .filter((f) => !['verify-llm-panel.mjs', 'verify-bundle-boot.mjs'].includes(path.basename(f)))
const hits = []
for (const file of sources) {
  const text = fs.readFileSync(file, 'utf8')
  if (/api\.imassc\.page|cloudStory|GM_getValue|GM_setValue|GM_deleteValue/.test(text)) {
    hits.push(path.relative(root, file))
  }
}
check('src/ 与 script/ 无私人云端残留', hits.length === 0, hits.join(',') || '0 命中')

if (fails.length) {
  console.log(`\n失败 ${fails.length} 项：${fails.join(' / ')}`)
  process.exit(1)
}
console.log('\n全部通过')
