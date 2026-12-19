/**
 * 可注入说话人 prompt / temperature 默认值 / 边界情况回归测试。
 * 运行：node script/verify-llm-speaker-prompt.mjs
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const fails = []
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`)
  if (!cond) fails.push(name)
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-speaker-'))
fs.mkdirSync(path.join(dir, 'src/utils'), { recursive: true })
for (const file of ['myLLM.js', 'request.js', 'retry.js', 'llmPrompt.js']) {
  let text = read(`src/utils/${file}`)
  text = text.replaceAll("from './request'", "from './request.js'")
  text = text.replaceAll("from './retry'", "from './retry.js'")
  text = text.replaceAll("from './llmPrompt'", "from './llmPrompt.js'")
  fs.writeFileSync(path.join(dir, 'src/utils', file), text)
}

const mem = new Map()
globalThis.localStorage = {
  getItem: (k) => mem.has(k) ? mem.get(k) : null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k)
}
const calls = []
globalThis.window = {
  GM_xmlhttpRequest (opt) {
    const data = JSON.parse(opt.data)
    const lines = JSON.parse(data.messages[1].content)
    calls.push({
      system: data.messages[0].content,
      lines: lines.slice(),
      temperature: data.temperature
    })
    const translated = lines.map((line, i) => `译${calls.length}-${i}:${line}`)
    const res = { choices: [{ message: { content: JSON.stringify(translated) }, finish_reason: 'stop' }] }
    opt.onload({ status: 200, responseText: JSON.stringify(res), response: res, statusText: 'OK' })
  }
}

const llm = await import(pathToFileURL(path.join(dir, 'src/utils/myLLM.js')).href)
const prompt = await import(pathToFileURL(path.join(dir, 'src/utils/llmPrompt.js')).href)

const baseConfig = () => JSON.stringify({
  enabled: true,
  skipCaiyun: true,
  baseUrl: 'https://example.test/v1',
  apiKey: 'k',
  model: 'm'
})
const withProviders = (patch) => JSON.stringify(Object.assign({
  enabled: true,
  skipCaiyun: true,
  temperature: 0.7,
  activeId: 'p1',
  providers: [{ id: 'p1', name: 'n', baseUrl: 'https://example.test/v1', apiKey: 'k', model: 'm', extraBody: '{}' }]
}, patch || {}))

mem.set('sczh:llm', baseConfig())
const base = llm.SYSTEM_PROMPT
const registry = prompt.buildSpeakerRegistry()
const terms = prompt.buildTermEntries()
const staffTag = '- 七草叶月（283Pro 事务员，非偶像）：'
const idolTag = '- 七草 日花：'

console.log('\n[数据层 / 名表差异]')
check('内置名表 28 条（上游 26 + 补丁 2）', prompt.IDOL_NAME_TABLE.length === 28,
  String(prompt.IDOL_NAME_TABLE.length))
check('补丁 鈴木羽那 → 铃木羽那', terms.some(t => t.source === '鈴木羽那' && t.target === '铃木羽那'))
check('补丁 郁田はるき → 郁田阳希', terms.some(t => t.source === '郁田はるき' && t.target === '郁田阳希'))
check('上游日花映射仍在', terms.some(t => t.source === '七草にちか' && t.target === '七草日花'))
const missingOverrides = prompt.IDOL_NAME_TABLE
  .map(e => `idol:${e.source}`)
  .filter(id => !prompt.IDOL_PROMPT_OVERRIDES[id] || !String(prompt.IDOL_PROMPT_OVERRIDES[id]).trim())
check('全部 28 名偶像均已配置定制说话人 prompt', missingOverrides.length === 0, missingOverrides.join(', '))
const validIdolIds = new Set(prompt.IDOL_NAME_TABLE.map(e => `idol:${e.source}`))
const extraOverrides = Object.keys(prompt.IDOL_PROMPT_OVERRIDES).filter(id => !validIdolIds.has(id))
check('IDOL_PROMPT_OVERRIDES 无无效 key', extraOverrides.length === 0, extraOverrides.join(', '))

console.log('\n[叶月 / 日花 不混淆]')
const staff = registry.find(p => p.id === 'staff:七草はづき')
const idol = registry.find(p => p.id === 'idol:七草 にちか')
check('两者是不同 ID 的两个条目', !!staff && !!idol && staff.id !== idol.id)
check('两者都不把姓氏「七草」作为别名', !staff.names.includes('七草') && !idol.names.includes('七草'))
check('叶月别名不含日花 / 日花别名不含叶月',
  !staff.names.some(n => n.includes('日花')) &&
  !idol.names.some(n => n.includes('叶月') || n.includes('はづき')))
const hitHazuki = prompt.matchProfiles(registry, ['おはよう'], ['はづき'])
check('はづき 只命中 staff 叶月', hitHazuki.some(p => p.id === staff.id) && !hitHazuki.some(p => p.id === idol.id))
const hitNichika = prompt.matchProfiles(registry, ['にちか、おはよう'], [])
check('台词中的 にちか 只命中偶像日花', hitNichika.some(p => p.id === idol.id) && !hitNichika.some(p => p.id === staff.id))

console.log('\n[283Pro 昵称与反向角色注入]')
const sysOnly = (lines, speakers = []) =>
  prompt.buildSystemPrompt({ base: '', registry, terms, lines, speakers })
const hasTermLine = (text, source, target) => text.includes(`- ${source} → ${target}`)
const hasProfileTag = (text, zh) => text.includes(`- ${zh}：`)
{
  const p = sysOnly(['ちょこ先輩、これ見て！'], ['果穂'])
  check('ちょこ先輩 命中术语', hasTermLine(p, 'ちょこ先輩', '巧可前辈（园田智代子的昵称）'))
  check('ちょこ先輩 不额外命中短词 ちょこ', !hasTermLine(p, 'ちょこ', '巧可（园田智代子的昵称）'))
  check('ちょこ先輩 反向注入 园田智代子 + 小宫果穗',
    hasProfileTag(p, '园田 智代子') && hasProfileTag(p, '小宫 果穗'))

  const c = sysOnly(['ちょこって呼んでね'])
  check('ちょこ 独立昵称命中术语', hasTermLine(c, 'ちょこ', '巧可（园田智代子的昵称）'))
  check('ちょこ 独立昵称注入 园田智代子', hasProfileTag(c, '园田 智代子'))

  const chocoIdol = sysOnly(['チョコアイドル'])
  check('チョコアイドル 命中称号术语', hasTermLine(chocoIdol, 'チョコアイドル', '巧克力偶像（园田智代子的称号）'))
  check('チョコアイドル 注入 园田智代子', hasProfileTag(chocoIdol, '园田 智代子'))

  for (const line of ['ちょこっと休もう', 'ちょこちょこ動く', 'ちょこんと座る', 'チョコ食べる']) {
    const n = sysOnly([line])
    check(`防误伤：${line} 不命中 ちょこ 术语`, !n.includes('巧可（园田智代子的昵称）'))
    check(`防误伤：${line} 不注入 园田智代子`, !hasProfileTag(n, '园田 智代子'))
  }
  const fy = sysOnly(['ふゆやすみ'])
  check('防误伤：ふゆやすみ 不命中 ふゆ 术语', !hasTermLine(fy, 'ふゆ', '冬优（黛冬优子的自称/昵称）'))
  check('防误伤：ふゆやすみ 不注入 黛冬优子', !hasProfileTag(fy, '黛 冬优子'))
}
{
  const cases = [
    ['こがたん', '小恋钟（月冈恋钟的爱称）', '月冈 恋钟'],
    ['まみみん', '小摩美美（田中摩美美的爱称）', '田中 摩美美'],
    ['さくやん', '小咲耶（白濑咲耶的爱称）', '白濑 咲耶'],
    ['きりりん', '小雾子（幽谷雾子的爱称）', '幽谷 雾子'],
    ['なーちゃん', '小奈（大崎甘奈的爱称）', '大崎 甘奈'],
    ['Ｐたん', 'P碳', '制作人'],
    ['ふゆちゃん', '冬优（黛冬优子的昵称）', '黛 冬优子'],
  ]
  for (const [source, target, zh] of cases) {
    const p = sysOnly([source])
    check(`${source} 命中术语`, hasTermLine(p, source, target))
    check(`${source} 注入 ${zh}`, hasProfileTag(p, zh))
  }
  check('八雲なみ 命中术语', hasTermLine(sysOnly(['八雲なみ']), '八雲なみ', '八云菜实'))
  check('ツイスタ 命中术语', hasTermLine(sysOnly(['ツイスタ']), 'ツイスタ', 'Twesta'))

  const promptSrc = read('src/utils/llmPrompt.js')
  check('llmPrompt.js 不含正则后行断言（旧解析器兼容）', !/\(\?<[=!]/.test(promptSrc))
  check('llmPrompt.js 使用函数匹配器拦叠词', promptSrc.includes('stripRepeatedChoco'))
  check('术语长词优先：ちょこ先輩 排在 ちょこ 之前',
    terms.findIndex(t => t.source === 'ちょこ先輩') < terms.findIndex(t => t.source === 'ちょこ'))
}

console.log('\n[官方派对活动术语]')
{
  const partyCases = [
    ['スプパ', '春季派对'],
    ['スプリングパーティー', '春季派对'],
    ['サマパ', '夏日派对'],
    ['サマーパーティー', '夏日派对'],
  ]
  for (const [source, target] of partyCases) {
    check(`${source} 命中派对术语`, hasTermLine(sysOnly([source]), source, target))
    check(`${source} 术语条目唯一`,
      prompt.EXTRA_TERMS.filter(t => t.source === source).length === 1)
  }
  for (const line of ['スプリング', 'スプリングコート', 'サマー', 'サマータイム', 'パーティー']) {
    const n = sysOnly([line])
    check(`防误伤：${line} 不命中派对术语`,
      !n.includes('春季派对') && !n.includes('夏日派对'))
  }
}

console.log('\n[纯片假名词条边界]')
{
  const m = prompt.matchKatakanaBoundary('ルカ')
  check('ルカ 边界：斑鳩ルカ / ルカちゃん / ルカさん命中',
    m('斑鳩ルカ') && m('ルカちゃん') && m('ルカさん'))
  check('ルカ 边界：イルカ / ウェルカムデザート不命中',
    !m('イルカ') && !m('ウェルカムデザート'))
  for (const line of ['ウェルカムデザート', 'イルカ', 'イルミネーション', 'シーズン']) {
    const n = sysOnly([line])
    check(`防误伤：${line} 不命中 ルカ / イルミネ / シーズ`,
      !n.includes('- ルカ →') && !n.includes('- イルミネ →') && !n.includes('SHHis'))
  }
  for (const [line, source, target] of [
    ['斑鳩ルカ', '斑鳩ルカ', '斑鸠路加'],
    ['ルカちゃん', 'ルカ', '路加'],
    ['ルカさん', 'ルカ', '路加'],
    ['イルミネの曲', 'イルミネ', 'illumination STARS'],
    ['放クラ', '放クラ', '放课后Climax Girls'],
  ]) {
    check(`${line} 仍命中 ${source}`, hasTermLine(sysOnly([line]), source, target))
  }
  for (const [source, target] of [
    ['イルミネーションスターズ', 'illumination STARS'],
    ['アルストロメリア', 'ALSTROEMERIA'],
    ['ストレイライト', 'Straylight'],
    ['スプリングパーティー', '春季派对'],
    ['サマーパーティー', '夏日派对'],
  ]) {
    const n = sysOnly([source])
    check(`${source} 长词完整命中`, hasTermLine(n, source, target))
    check(`${source} 不再拆出短词 イルミネ`, !n.includes('- イルミネ →'))
  }
}

console.log('\n[模板与边界]')
check('registry 为空 → 原样返回 base',
  prompt.buildSystemPrompt({ base, registry: [], terms: [], lines: ['はづき'], speakers: ['はづき'] }) === base)
const blankProfiles = registry.map(p => Object.assign({}, p, { prompt: '' }))
check('附加信息全为空 → 不生成人物段',
  prompt.buildSystemPrompt({ base, registry: blankProfiles, terms: [], lines: ['はづき'], speakers: ['はづき'] }) === base)
check('未匹配（全是路人）→ 不注入',
  prompt.buildSystemPrompt({ base, registry, terms, lines: ['こんにちは'], speakers: ['通行人A'] }) === base)
const partial = prompt.buildSystemPrompt({
  base, registry, terms, lines: ['はづき', '普通', 'にちか'], speakers: [null, '通行人', undefined]
})
check('部分匹配 + speakers 长度不符 → 只注入命中项', partial.includes(staffTag) && partial.includes(idolTag))
const weird = prompt.buildSystemPrompt({
  base,
  registry: [null, { names: null }, { names: ['はづき'], prompt: 'x', zh: 'y' }],
  terms: [null, { source: null }],
  lines: [null, 'はづき'],
  speakers: [1, {}, null]
})
check('非法 registry / terms / speakers 不抛错', typeof weird === 'string' && weird.startsWith(base))
const broken = prompt.buildSystemPrompt({
  base, registry, terms, lines: ['はづき'], speakers: ['はづき'],
  templates: { terms: { toString () { throw new Error('boom') } }, speakers: null }
})
check('模板渲染异常降级回基础 prompt', broken === base)
const t1 = prompt.renderTermsSection(terms, ['鈴木羽那が来た'])
const t2 = prompt.renderTermsSection(terms, ['にちかが来た'])
check('术语段只含本批出现项',
  t1.includes('鈴木羽那 → 铃木羽那') && !t1.includes('にちか → 日花') &&
  t2.includes('にちか → 日花') && !t2.includes('鈴木羽那 → 铃木羽那'))
const tUnit1 = prompt.renderTermsSection(terms, ['放課後クライマックスガールズです！'])
const tUnit2 = prompt.renderTermsSection(terms, ['アンティーカとStraylightのライブ'])
check('组合名使用简体中文名（放課後クライマックスガールズ）',
  tUnit1.includes('放課後クライマックスガールズ → 放课后Climax Girls') && !tUnit1.includes("L'Antica"))
const tUnitShort = prompt.renderTermsSection(terms, ['放クラの新曲'])
check('放クラ 也注入简体中文组合名',
  tUnitShort.includes('放クラ → 放课后Climax Girls') && !tUnitShort.includes('放課後クライマックスガールズ →'))
const tUnitCommon = prompt.renderTermsSection(terms, ['放課後の教室'])
check('防误伤：普通词 放課後 不注入组合名', !tUnitCommon.includes('放课后Climax Girls'))
const tSong = prompt.renderTermsSection(terms, ['ちょー『夢咲きAfter school』！'])
check('歌名注入简体中文名（夢咲きAfter school）',
  tSong.includes('夢咲きAfter school → 梦想盛开After school'))
check('SYSTEM_PROMPT 要求全部简体并禁止繁体/异体字/假名',
  base.includes('全部使用简体中文，禁止繁体字、异体字和日文假名'))
check('SYSTEM_PROMPT 规定句尾ー→～',
  base.includes('原文句尾的「ー」用「～」表达，不要保留'))
check('片假名与英文组合名按批注入且不误注入其他组合',
  tUnit2.includes("アンティーカ → L'Antica") && tUnit2.includes('Straylight → Straylight') && !tUnit2.includes('CoMETIK'))
const tSeason = prompt.renderTermsSection(terms, ['今シーズンのライブが楽しみ。'])
const tShiisu = prompt.renderTermsSection(terms, ['シーズの新曲'])
check('今シーズン 不注入 シーズ 术语', !tSeason.includes('シーズ →'))
check('真实组合名 シーズ 注入官方译名 SHHis',
  tShiisu.includes('シーズ → SHHis') && !tShiisu.includes('组合名；注意'))
const tBoth = prompt.renderTermsSection(terms, ['今シーズン、シーズの新曲'])
check('同一句里的真实 シーズ 仍注入，不被 シーズン 挡住', tBoth.includes('シーズ → SHHis'))

console.log('\n[temperature 默认值与迁移]')
check('默认 temperature = 0.2', llm.readConfig().temperature === 0.2, String(llm.readConfig().temperature))
mem.set('sczh:llm', withProviders())
check('旧默认 0.7 且未在 UI 改过 → 迁移为 0.2', llm.readConfig().temperature === 0.2)
mem.set('sczh:llm', withProviders({ temperatureTouched: true }))
check('用户显式设置过的 0.7 原样保留', llm.readConfig().temperature === 0.7)
llm.setGlobal({ temperature: 0.9 })
check('UI 仍可修改 temperature', llm.readConfig().temperature === 0.9)
mem.set('sczh:llm', baseConfig())

console.log('\n[批次注入集成]')
calls.length = 0
await llm.callLLM(['こんにちは。'])
check('无 context 时 system 与旧版逐字一致', calls[0].system === base)
check('请求里 temperature = 0.2', calls[0].temperature === 0.2, String(calls[0].temperature))

calls.length = 0
const lines = []
const speakers = []
for (let i = 0; i < 16; i++) {
  lines.push(i < 15 ? `鈴木羽那の台詞${i}` : `にちかの台詞${i}`)
  speakers.push(i < 15 ? 'はづき' : 'にちか')
}
const out = await llm.callLLM(lines, { registry, terms, speakers })
check('16 句按 15 行切成两批', calls.length === 2 && calls[0].lines.length === 15 && calls[1].lines.length === 1,
  calls.map(c => c.lines.length).join(','))
check('第 1 批注入叶月、不注入日花', calls[0].system.includes(staffTag) && !calls[0].system.includes(idolTag))
check('第 2 批注入日花、不注入叶月', calls[1].system.includes(idolTag) && !calls[1].system.includes(staffTag))
check('第 1 批术语只含本批的鈴木羽那',
  calls[0].system.includes('鈴木羽那 → 铃木羽那') && !calls[0].system.includes('にちか → 日花'))
check('第 2 批术语只含本批のにちか',
  calls[1].system.includes('にちか → 日花') && !calls[1].system.includes('鈴木羽那 → 铃木羽那'))
check('注入后译文仍按原下标回填',
  out.length === 16 && out[0].startsWith('译1-0:') && out[15].startsWith('译2-0:'))

calls.length = 0
await llm.callLLM(['こんにちは'], { registry: [], terms: [], speakers: [null] })
check('空 registry / 说话人为空 → system 不变', calls[0].system === base)

calls.length = 0
await llm.callLLM(['こんにちは'], { registry, terms, speakers: ['通行人A', '通行人B', '通行人C'] })
check('speakers 超长且全是路人 → 不注入', calls[0].system === base)

calls.length = 0
const mixed = await llm.callLLM(['はづき', '普通台词', 'にちか'], {
  registry, terms, speakers: [null, '通行人']
})
check('部分匹配 + speakers 长度不足 → 不异常',
  mixed.length === 3 && calls[0].system.includes(staffTag) && calls[0].system.includes(idolTag))

calls.length = 0
await llm.callLLM(['はづき'], {
  registry: [null, { names: null }], terms: [null, {}], speakers: [1, {}, null]
})
check('非法 context 形状 → 回退基础 prompt 且翻译成功', calls[0].system === base)

console.log('\n[单次翻译行数可配置]')
check('默认 batchSize = 15', llm.readConfig().batchSize === 15, String(llm.readConfig().batchSize))
llm.setGlobal({ batchSize: 5 })
check('setGlobal 可修改 batchSize 为 5', llm.readConfig().batchSize === 5, String(llm.readConfig().batchSize))
calls.length = 0
const out5 = await llm.callLLM(lines, { registry, terms, speakers })
check('batchSize=5 时 16 句切成 4 批（5,5,5,1）',
  calls.length === 4 && calls.map(c => c.lines.length).join(',') === '5,5,5,1',
  calls.map(c => c.lines.length).join(','))
check('batchSize=5 译文仍按原下标回填',
  out5.length === 16 && out5[0].startsWith('译1-0:') && out5[15].startsWith('译4-0:'))
llm.setGlobal({ batchSize: 30 })
calls.length = 0
await llm.callLLM(lines, { registry, terms, speakers })
check('batchSize=30 时 16 句合并为 1 批', calls.length === 1 && calls[0].lines.length === 16,
  calls.map(c => c.lines.length).join(','))
llm.setGlobal({ batchSize: 0 })
llm.setGlobal({ batchSize: 999 })
llm.setGlobal({ batchSize: 12.5 })
check('非法 batchSize 不覆盖已有配置', llm.readConfig().batchSize === 30, String(llm.readConfig().batchSize))
mem.set('sczh:llm', withProviders({ batchSize: 'bad' }))
check('损坏的存储 batchSize 回退默认 15', llm.readConfig().batchSize === 15, String(llm.readConfig().batchSize))
mem.set('sczh:llm', baseConfig())

console.log('\n[装配层静态检查]')
const transSrc = read('src/utils/translation.js')
const llmSrc = read('src/utils/myLLM.js')
const panelSrc = read('src/utils/llmPanel.js')
check('collectText 产出 speakerList', /speakerList\.push\(/.test(transSrc))
const llmTransCalls = transSrc.match(/llmTrans\([^)]*\)/g) || []
check('每处 llmTrans 都传 speakerList',
  llmTransCalls.length > 0 && llmTransCalls.every(s => s.includes('speakerList')),
  `${llmTransCalls.length} 处`)
check('装配层构建注册表与术语表', transSrc.includes('buildSpeakerRegistry') && transSrc.includes('buildTermEntries'))
check('myLLM 逐批构造 system', /const system = buildSystemPrompt\(/.test(llmSrc))
check('注入只取本批 speakers', /ctx\.speakers\[item\.index\]/.test(llmSrc))
check('llmPanel 提供单次翻译行数选项并写回全局配置',
  panelSrc.includes('sczh-llm-batch-preset') && panelSrc.includes('sczh-llm-batch-size') && panelSrc.includes('setGlobal({ batchSize:'))

if (fails.length) {
  console.log(`\n失败 ${fails.length} 项`)
  process.exit(1)
}
console.log('\n全部通过')
