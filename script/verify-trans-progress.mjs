/**
 * 机翻进度按钮（src/utils/story-tool.js）的行为回归测试。
 *
 * 加载真实 story-tool.js，用最小 DOM 桩捕获它订阅的 renderTransProgress，
 * 再按真机事件序列驱动，断言最终 class / 文字 / 进度。
 *
 * 全部为行为断言，不含对源码文本或压缩产物的正则匹配。
 * 运行：node script/verify-trans-progress.mjs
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-trans-progress-'))
fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
fs.mkdirSync(path.join(dir, 'src/utils'), { recursive: true })
fs.mkdirSync(path.join(dir, 'src/store'), { recursive: true })

const w = (rel, body) => fs.writeFileSync(path.join(dir, rel), body)

// 真实源码，只把相对 import 补上 .js、把第三方 CSV 库换成桩
const tool = fs.readFileSync(path.join(root, 'src/utils/story-tool.js'), 'utf8')
  .replace(/from ['"](\.[^'"]+)['"]/g, (m, spec) =>
    `from '${spec.endsWith('.js') ? spec : spec + '.js'}'`)
  .replace("from 'papaparse/papaparse.min'", "from './papaparse-stub.js'")
w('src/utils/story-tool.js', tool)
w('src/utils/papaparse-stub.js', 'export default { unparse: () => "" }')
w('src/utils/debounce.js', 'export default (fn) => fn')
w('src/config.js', `
export const saveConfig = () => {}
export const PREVIEW_COUNT = 10
export default { origin: 'https://example.test', story: 'normal' }
`)
w('src/utils/index.js', 'export const tryDownload = () => {}')
w('src/store/story.js', 'export const getStoryMap = () => new Map()')
w('src/utils/myLLM.js', 'export const onLLMProgress = (fn) => { globalThis.__renderTransProgress = fn }')

// ---- 最小 DOM 桩 ----
const styleVars = {}
const makeEl = () => {
  const classes = new Set()
  return {
    classList: {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      contains: c => classes.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : !!force
        if (on) classes.add(c); else classes.delete(c)
      },
      _set: classes
    },
    style: {
      setProperty(k, v) { styleVars[k] = v },
      getPropertyValue(k) { return styleVars[k] },
      display: 'flex'
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return textEl },
    querySelectorAll() { return [] },
    getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 } },
    insertAdjacentHTML() {},
    setAttribute() {},
    removeAttribute() {},
    get offsetWidth() { return 100 },
    textContent: '',
    title: '',
    files: []
  }
}
const textEl = { textContent: '' }
const cont = makeEl()
globalThis.document = {
  body: { insertAdjacentHTML() {} },
  getElementById(id) { return id === 'sczh-story-tool' ? cont : makeEl() },
  documentElement: { clientWidth: 1280, clientHeight: 720 },
  addEventListener() {}
}
globalThis.window = {
  innerWidth: 1280, innerHeight: 720,
  addEventListener() {}, removeEventListener() {}
}
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} }
// 不让 1800ms 的 restoreToolFace 在测试中执行，保持终态可断言
globalThis.setTimeout = () => 0
globalThis.clearTimeout = () => {}
globalThis.alert = () => {}
globalThis.FileReader = class {}

const showStoryTool = (await import(pathToFileURL(path.join(dir, 'src/utils/story-tool.js')).href)).default
showStoryTool({ name: '', filename: '', list: '', preview: new Map() })
const render = globalThis.__renderTransProgress
check('进度渲染函数已被订阅', typeof render === 'function')

const start = () => render({ phase: 'start', current: 0, total: 0, message: '正在机翻' })
const end = (status, message = status) => render({ phase: 'end', status, current: 0, total: 0, message })

console.log('\n[进度：完成 → 失败 必须改判为失败]')
start()
render({ current: 0, total: 2, message: '1/2' })
end('ok', '机翻完成')
check('成功态为 trans-done', cont.classList.contains('trans-done'))
check('进度为 100%', styleVars['--sczh-progress'] === '100%')
end('error', '机翻失败')
check('完成 → 失败 后为 trans-error', cont.classList.contains('trans-error'))
check('完成态已清除', !cont.classList.contains('trans-done'))
check('文字显示失败', textEl.textContent === '失败', textEl.textContent)

console.log('\n[进度：失败 → 完成 必须能恢复（自有 LLM 失败后上游译文命中）]')
start()
render({ current: 0, total: 2, message: '1/2' })
end('error', '机翻失败')
check('失败态为 trans-error', cont.classList.contains('trans-error'))
end('ok', '翻译完成')
check('失败 → 完成 后为 trans-done', cont.classList.contains('trans-done'))
check('失败态已清除', !cont.classList.contains('trans-error'))
check('文字显示完成', textEl.textContent === '完成', textEl.textContent)
check('进度恢复为 100%', styleVars['--sczh-progress'] === '100%')

console.log('\n[进度：重复的同结果 end 不重启动画]')
end('ok', '翻译完成')
check('重复 end:ok 不改变终态', cont.classList.contains('trans-done') && textEl.textContent === '完成')
end('error', '机翻失败')
check('完成 → 失败 仍可改判', cont.classList.contains('trans-error'))

console.log('\n[进度：批次事件重新进入翻译态]')
render({ current: 1, total: 3, message: '第 2/3 批' })
check('translating 已恢复', cont.classList.contains('translating'))
check('失败态已清除', !cont.classList.contains('trans-error'))
check('文字显示批次进度', textEl.textContent === '2/3', textEl.textContent)

start()
end('partial', '云端部分命中：14 句保留原文')
check('部分结果不显示全部完成', textEl.textContent === '部分' && !cont.classList.contains('trans-done') && cont.title.includes('14 句'))

if (fails.length) {
  console.log(`\n失败 ${fails.length} 项：${fails.join(' / ')}`)
  process.exit(1)
}
console.log('\n全部通过')
