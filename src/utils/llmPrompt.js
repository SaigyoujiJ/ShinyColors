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
const KATAKANA_BOUNDARY_RE = /[ァ-ヶー]/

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

/**
 * 组合名术语表：统一使用官方简体中文名或官方英文名，不要随意改写。
 * preserve: true 表示即使 source === target 也保留进术语段，明确告知模型原样保留。
 */
export const UNIT_NAME_TERMS = [
  { source: 'イルミネーションスターズ', target: 'illumination STARS' },
  { source: 'イルミネ', target: 'illumination STARS' },
  { source: 'illumination STARS', target: 'illumination STARS', preserve: true },
  { source: 'アンティーカ', target: "L'Antica" },
  { source: "L'Antica", target: "L'Antica", preserve: true },
  { source: '放課後クライマックスガールズ', target: '放课后Climax Girls' },
  { source: '放クラ', target: '放课后Climax Girls' },
  { source: 'アルストロメリア', target: 'ALSTROEMERIA' },
  { source: 'アルスト', target: 'ALSTROEMERIA' },
  { source: 'ALSTROEMERIA', target: 'ALSTROEMERIA', preserve: true },
  { source: 'ストレイライト', target: 'Straylight' },
  { source: 'ストレイ', target: 'Straylight' },
  { source: 'Straylight', target: 'Straylight', preserve: true },
  { source: 'ノクチル', target: 'noctchill' },
  { source: 'noctchill', target: 'noctchill', preserve: true },
  // 「シーズ」是「シーズン」的前缀。只在后面不是「ン」时算组合名，译名用官方名 SHHis。
  { source: 'シーズ', target: 'SHHis', match: (blob) => /シーズ(?!ン)/.test(blob) },
  { source: 'SHHis', target: 'SHHis', preserve: true },
  { source: 'コメティック', target: 'CoMETIK' },
  { source: 'CoMETIK', target: 'CoMETIK', preserve: true }
]

/**
 * 283Pro 偶像绰号 / 爱称 / 专有名词的固定译法。
 * 只要求“本批台词出现才注入”；match 用于排除日常词汇里的误命中。
 * 注意：这里刻意不使用正则后行断言（旧构建解析器 / 旧 Safari 兼容），
 * 改用函数匹配器先剔除「ちょこちょこ」这类叠词。
 */
const stripRepeatedChoco = (blob) => String(blob).replace(/ちょこ(?:ちょこ)+/g, '')

export const EXTRA_TERMS = [
  { source: 'チョコアイドル', target: '巧克力偶像（园田智代子的称号）' },
  { source: 'ちょこ先輩', target: '巧可前辈（园田智代子的昵称）' },
  { source: 'ちょこ', target: '巧可（园田智代子的昵称）', match: (blob) => /ちょこ(?!先輩|っと|ん)/.test(stripRepeatedChoco(blob)) },
  { source: 'チヨコ', target: '智代子' },
  { source: 'カホ', target: '果穗' },
  { source: 'ジュリ', target: '树里' },
  { source: 'リンゼ', target: '凛世' },
  { source: 'ナツハ', target: '夏叶' },
  { source: 'こがたん', target: '小恋钟（月冈恋钟的爱称）' },
  { source: 'まみみん', target: '小摩美美（田中摩美美的爱称）' },
  { source: 'さくやん', target: '小咲耶（白濑咲耶的爱称）' },
  { source: 'きりりん', target: '小雾子（幽谷雾子的爱称）' },
  { source: 'Ｐたん', target: 'P碳' },
  { source: 'Pたん', target: 'P碳' },
  { source: 'Ｐ氏', target: 'P氏' },
  { source: 'P氏', target: 'P氏', preserve: true },
  { source: 'なーちゃん', target: '小奈（大崎甘奈的爱称）' },
  { source: 'ふゆちゃん', target: '冬优（黛冬优子的昵称）' },
  { source: 'ふゆゆん', target: '冬优（黛冬优子的爱称）' },
  { source: 'ふゆ', target: '冬优（黛冬优子的自称/昵称）', match: (blob) => /ふゆ(?!ちゃん|ゆん|やすみ|ふく|もの|ぞら|かぜ|ばれ|じたく)/.test(blob) },
  { source: 'てんちゃん', target: '甜花（大崎甜花的爱称）' },
  { source: 'めぐちゃん', target: '小巡（八宫巡的爱称）' },
  { source: 'いとちゃん', target: '小糸（福丸小糸的爱称）' },
  { source: 'ひななん', target: '雏菜（市川雏菜的爱称）' },
  { source: '八雲なみ', target: '八云菜实' },
  { source: 'ツイスタ', target: 'Twesta' },
  { source: '夢咲きAfter school', target: '梦想盛开After school' },
  // 官方派对活动简称 / 全称
  { source: 'スプパ', target: '春季派对' },
  { source: 'スプリングパーティー', target: '春季派对' },
  { source: 'サマパ', target: '夏日派对' },
  { source: 'サマーパーティー', target: '夏日派对' }
]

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

/**
 * 28 名偶像的说话人 prompt（按 'idol:<日文全名>' 索引，按组合分组）。
 * 结合角色设定与上游剧情人工译文习惯编写，涵盖人设基调、敬语/平语、
 * 第一人称、对制作人称呼与标志性口癖译法。
 */
export const IDOL_PROMPT_OVERRIDES = {
  // illumination STARS
  'idol:櫻木 真乃': '温和软糯、略带怯意的高中女生，对制作人及他人常用礼貌敬语，第一人称用「我」；称制作人「制作人先生」，惊慌或放松时的「ほわっ／ほわぁ」译作「呼哇」。',
  'idol:風野 灯織': '认真要强、略微笨拙的优等生口吻，语气克制偏严谨，第一人称用「我」；对制作人用敬语或偏平淡的礼貌语，称呼直译「制作人」，害羞时偶有停顿。',
  'idol:八宮 めぐる': '阳光开朗、充满活力的日美混血少女，平语居多、亲切热情，第一人称用「我」；称制作人「制作人」，句尾语气明快自然。',

  // L'Antica
  'idol:月岡 恋鐘': '热情豪爽、元气满满的长崎少女，台词带长崎方言（ばい／とよ／どがん等），中文译作自然热情的口语即可，不必生硬套用特定地方方言；自称「我」或「咱」，称制作人「制作人」。',
  'idol:田中 摩美々': '慵懒随性、爱恶作剧的小恶魔口吻，常拖长音（ー／ぁ）并用半调侃的敬语（〜ですー／〜ケド），第一人称用「我」，称制作人「制作人」，保留漫不经心感。',
  'idol:白瀬 咲耶': '优雅从容、带点王子殿下气质的高挑少女，语调华丽温柔、略带戏剧感（如「呵呵」「〜ね／〜かい」），第一人称用「我」，称制作人「制作人」。',
  'idol:三峰 結華': '轻快俏皮、略带距离感与自嘲的亚文化系少女，常自称「三峰」（有时用「我」）；称制作人「P碳」（Ｐたん）或「P氏」（Ｐ氏），也直呼「制作人」；对队友的爱称固定为「こがたん」→小恋钟、「まみみん」→小摩美美、「さくやん」→小咲耶、「きりりん」→小雾子；语调灵动活泼。',
  'idol:幽谷 霧子': '轻声细语、梦幻温柔的少女，语速缓慢多停顿（……），第一人称用「我」，称制作人「制作人先生」；习惯对动物或物品加「さん」，可依语境译作拟人化爱称（如「小老鼠」「〇〇先生」）。',

  // 放課後クライマックスガールズ
  'idol:小宮 果穂': '正义感十足、元气满满的小学生，对年长者和制作人一律用认真响亮的敬语，第一人称用「我」，称制作人「制作人」或「制作人先生」，语气直率充满干劲；称呼园田智代子为「巧可前辈」（ちょこ先輩）。',
  'idol:園田 智代子': '亲切阳光、爱吃甜食的元气女高中生，第一人称用「我」；对制作人用礼貌活泼的敬语（「制作人先生」），对同伴用轻松平语，擅长缓和气氛；昵称「巧可」（ちょこ）、称号「巧克力偶像」（チョコアイドル），果穗等后辈称她「巧可前辈」（ちょこ先輩）。',
  'idol:西城 樹里': '爽朗直率、略带男孩子气的傲娇少女，平语口语化（〜だろ／〜ねーし／〜じゃん），第一人称用「我」，称制作人「制作人」，表面嘴硬其实很重情义。',
  'idol:杜野 凛世': '沉静典雅的大和抚子，说话缓慢多省略号停顿，使用古风敬语（〜でございます／〜ゆえ），常自称「凛世」；称制作人「制作人大人」或「制作人阁下」（プロデューサーさま），语气温婉克制。',
  'idol:有栖川 夏葉': '自信高傲、自律要强的大小姐，语气干脆利落带大小姐口吻（〜わ／〜ちょうだい），第一人称用「我」，称制作人「制作人」，表达充满气场与热情。',

  // ALSTROEMERIA
  'idol:大崎 甘奈': '甜美时尚、外向贴心的辣妹系双胞胎妹妹，常自称「甘奈」（正式场合用「我」），称制作人「制作人先生」；语调轻快俏皮，保留原文中的「☆」等情绪符号。',
  'idol:大崎 甜花': '内向慢热、容易紧张结巴的双胞胎姐姐，常自称「甜花」，称甘奈「小奈」（なーちゃん）、称制作人「制作人先生」；多停顿与结巴，傻笑声「にへへ」译作「嘿嘿」。',
  'idol:桑山 千雪': '温柔知性、包容力强的成年大姐姐，第一人称用「我」，称制作人「制作人先生」；语气温柔和煦、略带礼貌的敬语与母性关怀，偶尔流露俏皮。',

  // Straylight
  'idol:芹沢 あさひ': '14岁天才少女，好奇心极强、思维跳跃直率，第一人称用「我」，称制作人「制作人」；常用体育系缩略敬语「〜っす」，中文译作自然利落的口语即可，不必强加生硬敬称。',
  'idol:黛 冬優子': '具有明显双面性：外人/营业模式下甜美可爱，自称「冬优」（ふゆ），称制作人「制作人先生」；私下本性暴露时毒舌傲娇、平语直率，自称「我」，称制作人「你」或「你这家伙」（あんた），务必随原文语气切换。',
  'idol:和泉 愛依': '平时是开朗随性的辣妹，自称「咱」（うち）或「我」，爱拖长音（〜）并用轻快口语（マジ／じゃん／っしょ），称制作人「制作人」；舞台/营业模式则切换为寡言冷酷口吻（自称「我」）。',

  // noctchill
  'idol:浅倉 透': '自然随性、飘忽难测的透明感少女，说话极简、多留白与短句，平语居多，第一人称用「我」，称制作人「制作人」，不要把短句过度补全或扩写。',
  'idol:樋口 円香': '冷淡敏锐、戒心很强的毒舌少女，对制作人保持距离，常用冷冰冰的敬语讽刺对方并称其「你」（あなた），对幼驯染用简短平语；第一人称用「我」，译文保持克制冷峭。',
  'idol:福丸 小糸': '胆小认真、爱操心的努力家，容易紧张结巴，受惊时的「ぴぇっ／ぴぇ……」译作「噼诶」；第一人称用「我」，对幼驯染用平语，对制作人（「制作人先生」）及他人用礼貌敬语。',
  'idol:市川 雛菜': '轻松随性、我行我素的享乐主义少女，常自称「雏菜」，直呼「制作人」；语尾爱拖长音「〜」，口癖「やは〜」译作「呀哈〜」，「しあわせ〜」译作「好幸福〜」。',

  // SHHis
  'idol:七草 にちか': '七草日花（偶像，非事务员叶月）：16岁，第一人称用「我」，称制作人「制作人」或「制作人先生」；表面活泼客气、略带讨好感，独白或受挫时则敏感自卑又带刺，按原文情绪如实呈现。',
  'idol:緋田 美琴': '高挑成熟、全身心投入舞台的努力型偶像，生活上略显天然；说话简短平缓直接，平语为主，第一人称用「我」，直呼「制作人」，语气沉静不夸张。',

  // CoMETIK
  'idol:斑鳩 ルカ': '孤僻厌世、戒心极强的前独行偶像，第一人称用「我」；语气冷淡暴躁、常带嘲讽与抗拒，对他人/粉丝偶用粗口（オマエら／〜ねェよ），译文保持尖锐与压抑感，不要柔化。',
  'idol:鈴木 羽那': '纯真天然、毫无防备的温柔少女，平语为主、亲切自然，第一人称用「我」，直呼「制作人」；说话直白坦率、带着轻松暖意，没有心机感。',
  'idol:郁田 はるき': '感性细腻、热爱美术与创作的少女，第一人称用「我」，对制作人用礼貌轻柔的敬语（「制作人」或「制作人先生」）；说话温和认真、偶有思索停顿与独特比喻。'
}

/**
 * 偶像别名覆盖：字符串按子串匹配，RegExp / 函数按 blob 测试。
 * 用途：台词里出现队友/后辈对自己的爱称时，反向注入对应角色设定。
 */
export const IDOL_ALIAS_OVERRIDES = {
  'idol:園田 智代子': ['ちょこ先輩', 'チョコアイドル', 'チヨコ', (blob) => /ちょこ(?!っと|ん)/.test(stripRepeatedChoco(blob))],
  'idol:小宮 果穂': ['カホ'],
  'idol:西城 樹里': ['ジュリ'],
  'idol:杜野 凛世': ['リンゼ'],
  'idol:有栖川 夏葉': ['ナツハ'],
  'idol:月岡 恋鐘': ['こがたん'],
  'idol:田中 摩美々': ['まみみん'],
  'idol:白瀬 咲耶': ['さくやん'],
  'idol:幽谷 霧子': ['きりりん'],
  'idol:大崎 甘奈': ['なーちゃん'],
  'idol:大崎 甜花': ['てんちゃん'],
  'idol:八宮 めぐる': ['めぐちゃん'],
  'idol:黛 冬優子': ['ふゆちゃん', 'ふゆゆん', /ふゆ(?!やすみ|ふく|もの|ぞら|かぜ|ばれ|じたく)/],
  'idol:福丸 小糸': ['いとちゃん'],
  'idol:市川 雛菜': ['ひななん']
}

/**
 * 白名单：制作人 + 七草叶月（事务员）+ 角色名表中的偶像。
 * 路人角色不在注册表内，永远不会被注入。
 */
export const BASE_SPEAKER_PROFILES = [
  {
    id: 'producer',
    group: 'staff',
    zh: '制作人',
    names: ['プロデューサー', 'プロデューサ', '制作人', 'Ｐたん', 'Pたん', 'Ｐ氏', 'P氏'],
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
  terms: '术语对照（仅列出本批台词涉及的条目，请统一按此译名或保留原文，组合名不要随意意译）：\n{items}',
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
  const remember = (aliases) => aliases.forEach(n => { if (typeof n === 'string') known.add(n) })
  registry.forEach(p => remember(p.names.map(str)))

  const addIdol = (entry) => {
    const aliases = idolAliases(entry)
    if (!aliases.length) return
    const id = `idol:${entry.source}`
    const names = aliases.concat(Array.isArray(IDOL_ALIAS_OVERRIDES[id]) ? IDOL_ALIAS_OVERRIDES[id] : [])
    registry.push({
      id,
      group: 'idol',
      zh: entry.target,
      names,
      prompt: IDOL_PROMPT_OVERRIDES[id] || DEFAULT_IDOL_PROMPT
    })
    remember(names)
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

/**
 * 纯片假名词条的边界匹配器：避免短词在更长外来词中误命中。
 * 逐次扫描 source 的出现位置，只有前后字符都不是片假名（含长音符）时才命中。
 * 不使用后行断言，兼容旧构建链与旧浏览器。
 */
export const matchKatakanaBoundary = (source) => {
  const needle = str(source)
  if (!needle) return () => false
  return (text) => {
    const haystack = String(text == null ? '' : text)
    let at = haystack.indexOf(needle)
    while (at !== -1) {
      const before = at > 0 ? haystack[at - 1] : ''
      const after = at + needle.length < haystack.length ? haystack[at + needle.length] : ''
      if (!KATAKANA_BOUNDARY_RE.test(before) && !KATAKANA_BOUNDARY_RE.test(after)) return true
      at = haystack.indexOf(needle, at + 1)
    }
    return false
  }
}

/** 术语对照表：内置名表 + 组合名表 + 远端名表，去重后供按批筛选 */
export const buildTermEntries = (idolNameMap) => {
  const map = new Map()
  const put = (source, target, preserve = false, match) => {
    const s = str(source)
    const t = str(target)
    if (!s || !t || (!preserve && s === t) || s.length < MIN_ALIAS_LENGTH) return
    if (!match && /^[ァ-ヶー]+$/.test(s)) match = matchKatakanaBoundary(s)
    if (!map.has(s)) map.set(s, { source: s, target: t, preserve: !!preserve, match })
  }
  IDOL_NAME_TABLE.forEach(entry => {
    nameVariants(entry.source, entry.target).forEach(v => put(v.source, v.target))
  })
  UNIT_NAME_TERMS.forEach(entry => put(entry.source, entry.target, entry.preserve, entry.match))
  EXTRA_TERMS.forEach(entry => put(entry.source, entry.target, entry.preserve, entry.match))
  if (idolNameMap instanceof Map) {
    idolNameMap.forEach((target, source) => put(source, target))
  }
  // 长词优先于短词（同长度保持原有顺序），避免短别名抢先占位或误命中。
  return Array.from(map.values()).sort((a, b) => b.source.length - a.source.length)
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
      if (alias instanceof RegExp) return alias.test(blob)
      if (typeof alias === 'function') return alias(blob)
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
    if (source.length < MIN_ALIAS_LENGTH || !target || (!term.preserve && source === target)) continue
    const hit = typeof term.match === 'function' ? term.match(blob) : blob.includes(source)
    if (!hit) continue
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
