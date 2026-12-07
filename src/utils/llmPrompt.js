/**
 * 自有 LLM 的可注入 prompt 上下文（纯函数、无 IO / 无 DOM 依赖）。
 *
 * 分层：
 *  1) 数据层：内置偶像名表 + 说话人注册表（稳定 ID，避免同名/同姓角色串味）
 *  2) 模板层：PROMPT_TEMPLATES 用 {items} 等占位符拼装「术语段 / 人物段」
 *  3) 由 myLLM.js 在每一批调用 buildSystemPrompt，只注入本批命中的内容
 *
 * 上游名表：https://github.com/biuuu/ShinyColors/blob/gh-pages/data/etc/idol-name.csv
 * 该表较旧（26 人），IDOL_NAME_PATCHES 补齐后续追加的两名偶像。
 *
 * 重要：七草叶月（283Pro 事务员，はづき，speaker-icon id=901 / sub）
 * 与七草日花（偶像，にちか，speaker-icon id=024）是两个人。
 * 两者 ID 独立，且都不把姓氏「七草」作为匹配别名；中文短名「叶月」
 * 只属于 staff 条目，「日花」只属于偶像条目，从匹配规则上杜绝混淆。
 */
const MIN_ALIAS_LENGTH = 2
const MAX_TERM_ITEMS = 40
const MAX_SPEAKER_ITEMS = 12

const str = (v) => (v == null ? '' : String(v)).trim()

/** 上游 CSV 的 26 条，顺序保持一致；格式为「姓 名」→「姓 名」 */
export const UPSTREAM_IDOL_NAMES = [
  ['櫻木 真乃', '樱木 真乃'],
  ['風野 灯織', '风野 灯织'],
  ['八宮 めぐる', '八宫 巡'],
  ['月岡 恋鐘', '月冈 恋钟'],
  ['田中 摩美々', '田中 摩美美'],
  ['白瀬 咲耶', '白濑 咲耶'],
  ['三峰 結華', '三峰 结华'],
  ['幽谷 霧子', '幽谷 雾子'],
  ['小宮 果穂', '小宫 果穗'],
  ['園田 智代子', '园田 智代子'],
  ['西城 樹里', '西城 树里'],
  ['杜野 凛世', '杜野 凛世'],
  ['有栖川 夏葉', '有栖川 夏叶'],
  ['大崎 甘奈', '大崎 甘奈'],
  ['大崎 甜花', '大崎 甜花'],
  ['桑山 千雪', '桑山 千雪'],
  ['芹沢 あさひ', '芹泽 朝日'],
  ['黛 冬優子', '黛 冬优子'],
  ['和泉 愛依', '和泉 爱依'],
  ['浅倉 透', '浅仓 透'],
  ['樋口 円香', '樋口 圆香'],
  ['福丸 小糸', '福丸 小糸'],
  ['市川 雛菜', '市川 雏菜'],
  ['七草 にちか', '七草 日花'],
  ['緋田 美琴', '绯田 美琴'],
  ['斑鳩 ルカ', '斑鸠 路加']
]

/** 上游表缺失的映射：鈴木羽那=铃木羽那、郁田はるき=郁田阳希 */
export const IDOL_NAME_PATCHES = [
  ['鈴木 羽那', '铃木 羽那'],
  ['郁田 はるき', '郁田 阳希']
]

export const IDOL_NAME_TABLE = UPSTREAM_IDOL_NAMES.concat(IDOL_NAME_PATCHES)
  .map(pair => ({ source: pair[0], target: pair[1] }))

/** 「姓 名」派生出带空格全名 / 无空格全名 / 名 三种写法 */
export const nameVariants = (source, target) => {
  const s = str(source)
  const t = str(target)
  if (!s || !t) return []
  const sp = s.split(/\s+/)
  const tp = t.split(/\s+/)
  const out = [{ source: s, target: t }, { source: sp.join(''), target: tp.join('') }]
  if (sp.length > 1 && tp.length > 1 && sp[1] && tp[1]) {
    out.push({ source: sp[1], target: tp[1] })
  }
  return out
}

const idolAliases = (entry) => {
  const set = new Set()
  nameVariants(entry.source, entry.target).forEach(v => {
    set.add(v.source)
    set.add(v.target)
  })
  return Array.from(set).filter(n => str(n).length >= MIN_ALIAS_LENGTH)
}

const DEFAULT_IDOL_PROMPT = '偶像台词：使用术语表中的简体中文译名，保持原句的语气、口癖与称呼习惯，不要添加原文没有的说明。'

/** 后续要定制某个偶像的说话人信息，按 'idol:<日文全名>' 加一条即可 */
export const IDOL_PROMPT_OVERRIDES = {}

/**
 * 白名单：制作人 + 七草叶月（事务员）+ 角色名表中的偶像。
 * 路人角色不在注册表内，永远不会被注入。
 */
export const BASE_SPEAKER_PROFILES = [
  {
    id: 'producer',
    group: 'staff',
    zh: '制作人',
    names: ['プロデューサー', 'プロデューサ', '制作人'],
    prompt: '制作人（玩家视角）的台词：第一人称用「我」，语气克制、礼貌但不过分恭敬；称呼偶像时用其译名，不要添加原文没有的敬称。'
  },
  {
    id: 'staff:七草はづき',
    group: 'staff',
    zh: '七草叶月（283Pro 事务员，非偶像）',
    names: ['はづき', '葉月', '七草はづき', '七草 はづき', '七草葉月', '七草 葉月', '叶月', '七草叶月'],
    prompt: '七草叶月是 283Pro 的事务员，不是偶像，也不是七草日花：成年女性的职场口吻，温和、干练、略带疲惫感；译名固定为「叶月」，不要译成「羽月」。'
  }
]

/** 可替换的模板；后续扩展说话人信息只需改这里或 profile.prompt */
export const PROMPT_TEMPLATES = {
  terms: '术语对照（仅列出本批台词涉及的条目，请统一按此译名，不要自行音译）：\n{items}',
  termItem: '- {source} → {target}',
  speakers: '本批台词涉及以下人物，请据其身份调整语气与称谓；未列出的人物按普通台词处理：\n{items}',
  speakerItem: '- {name}：{prompt}',
  footer: '以上补充规则不改动「只输出等长 JSON 字符串数组」的要求。'
}

const render = (template, vars) => String(template == null ? '' : template)
  .replace(/\{(\w+)\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match)

const blobOf = (lines) => (Array.isArray(lines) ? lines : [])
  .map(line => (line == null ? '' : String(line)))
  .join('\n')

/**
 * 注册表：内置名表为骨架，远端 getIdolName() 里新增的「带空格全名」
 * 会自动补进来，短名与姓氏不会被误当成独立人物。
 */
export const buildSpeakerRegistry = (idolNameMap) => {
  const registry = BASE_SPEAKER_PROFILES.map(p => Object.assign({}, p, { names: p.names.slice() }))
  const known = new Set()
  const remember = (aliases) => aliases.forEach(n => known.add(n))
  registry.forEach(p => remember(p.names.map(str)))

  const addIdol = (entry) => {
    const aliases = idolAliases(entry)
    if (!aliases.length) return
    const id = `idol:${entry.source}`
    registry.push({
      id,
      group: 'idol',
      zh: entry.target,
      names: aliases,
      prompt: IDOL_PROMPT_OVERRIDES[id] || DEFAULT_IDOL_PROMPT
    })
    remember(aliases)
  }

  IDOL_NAME_TABLE.forEach(addIdol)
  if (idolNameMap instanceof Map) {
    idolNameMap.forEach((target, source) => {
      const s = str(source)
      const t = str(target)
      if (!s || !t || !/\s/.test(s) || known.has(s)) return
      addIdol({ source: s, target: t })
    })
  }
  return registry
}

/** 术语对照表：内置名表 + 远端名表，去重后供按批筛选 */
export const buildTermEntries = (idolNameMap) => {
  const map = new Map()
  const put = (source, target) => {
    const s = str(source)
    const t = str(target)
    if (!s || !t || s === t || s.length < MIN_ALIAS_LENGTH) return
    if (!map.has(s)) map.set(s, t)
  }
  IDOL_NAME_TABLE.forEach(entry => {
    nameVariants(entry.source, entry.target).forEach(v => put(v.source, v.target))
  })
  if (idolNameMap instanceof Map) {
    idolNameMap.forEach((target, source) => put(source, target))
  }
  return Array.from(map, ([source, target]) => ({ source, target }))
}

/**
 * 匹配本批出现的说话人。
 * speakers 长度可与 lines 不一致、可含 null/空串，均按「该行无说话人」处理。
 */
export const matchProfiles = (registry, lines, speakers) => {
  if (!Array.isArray(registry) || !registry.length) return []
  const parts = []
  if (Array.isArray(lines)) lines.forEach(line => { if (line != null) parts.push(String(line)) })
  if (Array.isArray(speakers)) {
    speakers.forEach(name => { if (name != null && str(name)) parts.push(String(name)) })
  }
  const blob = parts.join('\n')
  if (!blob) return []
  return registry.filter(profile => {
    if (!profile || !Array.isArray(profile.names)) return false
    return profile.names.some(alias => {
      const name = str(alias)
      return name.length >= MIN_ALIAS_LENGTH && blob.includes(name)
    })
  })
}

export const renderTermsSection = (terms, lines, templates = PROMPT_TEMPLATES) => {
  if (!Array.isArray(terms) || !terms.length) return ''
  const blob = blobOf(lines)
  if (!blob) return ''
  const items = []
  for (const term of terms) {
    if (!term || typeof term !== 'object') continue
    const source = str(term.source)
    const target = str(term.target)
    if (source.length < MIN_ALIAS_LENGTH || !target || source === target) continue
    if (!blob.includes(source)) continue
    items.push(render(templates.termItem, { source, target }))
    if (items.length >= MAX_TERM_ITEMS) break
  }
  return items.length ? render(templates.terms, { items: items.join('\n') }) : ''
}

export const renderSpeakersSection = (registry, lines, speakers, templates = PROMPT_TEMPLATES) => {
  const items = matchProfiles(registry, lines, speakers)
    .map(profile => {
      const prompt = str(profile.prompt)
      if (!prompt) return ''
      return render(templates.speakerItem, {
        name: str(profile.zh) || str(profile.id),
        prompt
      })
    })
    .filter(Boolean)
    .slice(0, MAX_SPEAKER_ITEMS)
  return items.length ? render(templates.speakers, { items: items.join('\n') }) : ''
}

/**
 * 逐批构造 system prompt。基础规则永远在前；没有命中任何补充信息时
 * 原样返回 base，保证旧行为与旧测试逐字一致。任何异常都降级回 base。
 */
export const buildSystemPrompt = (options = {}) => {
  const base = options.base == null ? '' : String(options.base)
  try {
    const templates = Object.assign({}, PROMPT_TEMPLATES, options.templates || {})
    const lines = Array.isArray(options.lines) ? options.lines : []
    const speakers = Array.isArray(options.speakers) ? options.speakers : []
    const sections = [
      renderTermsSection(options.terms, lines, templates),
      renderSpeakersSection(options.registry, lines, speakers, templates)
    ].filter(Boolean)
    if (!sections.length) return base
    const footer = render(templates.footer, {})
    return [base, sections.join('\n\n'), footer].filter(Boolean).join('\n\n')
  } catch (e) {
    return base
  }
}

export default buildSystemPrompt
