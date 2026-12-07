/**
 * 空白 / 仅换行原文不再整段丢弃译文，且按钮最终状态跟写回结果一致。
 * 运行：node script/verify-llm-blank-lines.mjs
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-blank-'))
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
    const lines = JSON.parse(JSON.parse(opt.data).messages[1].content)
    calls.push(lines.slice())
    const translated = lines.map((line, i) => `译${calls.length}-${i}:${line}`)
    const res = { choices: [{ message: { content: JSON.stringify(translated) }, finish_reason: 'stop' }] }
    opt.onload({ status: 200, responseText: JSON.stringify(res), response: res, statusText: 'OK' })
  }
}

const llm = await import(pathToFileURL(path.join(dir, 'src/utils/myLLM.js')).href)
mem.set('sczh:llm', JSON.stringify({
  enabled: true,
  skipCaiyun: true,
  baseUrl: 'https://example.test/v1',
  apiKey: 'k',
  model: 'm'
}))

const events = []
llm.onLLMProgress(e => events.push({
  phase: e.phase, status: e.status, current: e.current, total: e.total
}))

const lines = []
for (let i = 0; i < 16; i++) lines.push(i === 3 ? '\n' : i === 7 ? '台词A\n台词B' : `句${i}`)
const out = await llm.callLLM(lines)
const oldIsFull = (list) => Array.isArray(list) && list.length === lines.length &&
  list.every(t => t && String(t).trim())

check('16 句分成最多 15 行的两批', calls.length === 2 && calls[0].length === 14 && calls[1].length === 1,
  calls.map(c => c.length).join(','))
check('空行没有发给模型', calls.every(batch => batch.every(line => String(line).trim())))
check('元素内换行仍是一句', calls[0].includes('台词A\n台词B'))
check('空行原位保留', out[3] === '\n', JSON.stringify(out && out[3]))
check('其余译文按原下标写回', out[0].startsWith('译1-0:句0') && out[7].includes('台词A\n台词B') && out[15].startsWith('译2-0:句15'))
check('旧 isFull 会整段否决', oldIsFull(out) === false)
check('acceptsLlmResult 保留其余译文', llm.acceptsLlmResult(out, lines) === true)
check('成功时 callLLM 不发 end:ok', !events.some(e => e.phase === 'end' && e.status === 'ok'),
  events.map(e => `${e.phase}:${e.status}`).join(' '))

const transSrc = read('src/utils/translation.js')
check('跳过彩云的 LLM 用 acceptsLlmResult', transSrc.includes('acceptsLlmResult(transList, fixedTextList)'))
check('彩云失败后的 LLM 兜底用 acceptsLlmResult', transSrc.includes('acceptsLlmResult(fallback, fixedTextList)'))
check('彩云仍用 isFull', /retryOnce\(\s*\(\) => caiyunTrans\(fixedTextList\), isFull/.test(transSrc))

function loadRender () {
  const src = read('src/utils/story-tool.js')
  const start = src.indexOf('  let restoreTimer')
  const end = src.indexOf('  onLLMProgress(renderTransProgress)')
  const timers = []
  const cont = {
    className: '',
    classes: new Set(),
    styleMap: {},
    title: '',
    offsetWidth: 1,
    classList: null,
    style: null
  }
  cont.classList = {
    contains: (c) => cont.classes.has(c),
    add: (c) => cont.classes.add(c),
    remove: (...cs) => cs.forEach(c => cont.classes.delete(c)),
    toggle: (c, on) => { if (on) cont.classes.add(c); else cont.classes.delete(c) }
  }
  cont.style = {
    setProperty: (k, v) => { cont.styleMap[k] = v }
  }
  const textEl = { textContent: '剧情' }
  const render = new Function('cont', 'textEl', 'clearTimeout', 'setTimeout', `
    ${src.slice(start, end)}
    return renderTransProgress
  `)(cont, textEl, (id) => {
    const i = timers.findIndex(t => t.id === id)
    if (i >= 0) timers.splice(i, 1)
  }, (fn) => {
    const id = timers.length + 1
    timers.push({ id, fn })
    return id
  })
  return { render, cont, textEl }
}

const ui = loadRender()
ui.render({ phase: 'start', status: 'running', current: 0, total: 2, message: '开始' })
ui.render({ phase: 'end', status: 'ok', current: 2, total: 2, message: '翻译完成' })
check('先收到成功 end 时按钮显示完成', ui.textEl.textContent === '完成' && ui.cont.classList.contains('trans-done'))
ui.render({ phase: 'end', status: 'error', current: 0, total: 0, message: '机翻失败' })
check('随后的失败 end 把按钮改成失败', ui.textEl.textContent === '失败' && ui.cont.classList.contains('trans-error') && !ui.cont.classList.contains('trans-done'))

const uiOk = loadRender()
uiOk.render({ phase: 'progress', status: 'running', current: 1, total: 2, message: '已完成' })
uiOk.render({ phase: 'end', status: 'ok', current: 2, total: 2, message: '机翻完成' })
uiOk.render({ phase: 'end', status: 'ok', current: 0, total: 0, message: '机翻完成' })
check('重复的成功 end 仍显示完成', uiOk.textEl.textContent === '完成' && uiOk.cont.classList.contains('trans-done'))

window.GM_xmlhttpRequest = (opt) => {
  const res = { choices: [{ message: { content: '[""]' }, finish_reason: 'stop' }] }
  opt.onload({ status: 200, responseText: JSON.stringify(res), response: res, statusText: 'OK' })
}
const nonBlank = await llm.callLLM(['有字'])
check('非空原文译成空串仍整段失败', Array.isArray(nonBlank) && nonBlank.length === 0)

if (fails.length) {
  console.log(`\n失败 ${fails.length} 项`)
  process.exit(1)
}
console.log('\n全部通过')
