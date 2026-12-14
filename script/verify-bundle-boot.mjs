/**
 * 真实构建产物的启动冒烟测试。
 *
 * 用 vm 在「模拟浏览器 + 油猴沙箱」里真正执行 dist/ShinyColors.user.js，
 * 确认模块求值阶段没有循环引用导致的崩溃，并且油猴菜单确实注册成功。
 *
 * 这一步是为了拦住 config ↔ llmPanel ↔ store/story ↔ fetch 这类启动期环路：
 * 单测各模块都正常，但 Rollup 打包成 IIFE 后求值顺序变化会让脚本在
 * 注册菜单之前就抛 TypeError，用户侧表现为「菜单完全消失」。
 *
 * 运行：node script/verify-bundle-boot.mjs（需先 npm run build）
 */
import fs from 'fs'
import path from 'path'
import vm from 'node:vm'
import { fileURLToPath } from 'url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bundle = path.join(root, 'dist/ShinyColors.user.js')

const fails = []
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + detail : ''}`)
  if (!cond) fails.push(name)
}

if (!fs.existsSync(bundle)) {
  console.error('缺少 dist/ShinyColors.user.js，请先运行 npm run build')
  process.exit(1)
}
const code = fs.readFileSync(bundle, 'utf8')

// 期望注册的核心菜单（标题里含这些关键字即可）
const EXPECTED = [
  '检查更新',
  '自有 LLM 设置',
  '测试当前 LLM 配置',
  '剧情提取',
  'BGM',
  '双语翻译',
  '开发模式',
  '调整窗口尺寸',
  '机翻',
  '数据源'
]

const makeSandbox = () => {
  const menus = []
  const httpCalls = []
  const storage = new Map()
  const session = new Map()
  let timerId = 1

  const store = (map) => ({
    get length() { return map.size },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
    clear: () => map.clear()
  })

  const documentStub = {
    readyState: 'loading',
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: () => ({
      style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {}, appendChild() {}, remove() {}, addEventListener() {}
    }),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    head: { appendChild: () => {} },
    body: { insertAdjacentHTML: () => {}, appendChild: () => {}, style: {} },
    documentElement: { clientWidth: 1600, clientHeight: 900 }
  }

  const sandbox = {
    console: { log() {}, info() {}, warn() {}, error() {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    document: documentStub,
    location: {
      href: 'https://shinycolors.enza.fun/',
      hash: '', search: '', pathname: '/',
      origin: 'https://shinycolors.enza.fun',
      hostname: 'shinycolors.enza.fun'
    },
    navigator: { userAgent: 'smoke-test', language: 'ja-JP' },
    localStorage: store(storage),
    sessionStorage: store(session),
    // 计时器不真正触发，保证测试快速结束且不产生后台回调
    setTimeout: () => timerId++,
    clearTimeout: () => {},
    setInterval: () => timerId++,
    clearInterval: () => {},
    requestAnimationFrame: () => timerId++,
    cancelAnimationFrame: () => {},
    // 启动阶段不应发网络请求；真的发了就挂起，避免污染外网
    fetch: () => new Promise(() => {}),
    GM_registerMenuCommand: (text, fn) => {
      menus.push(text)
      return timerId++
    },
    GM_unregisterMenuCommand: () => {},
    GM_xmlhttpRequest: (opts) => { httpCalls.push(opts && opts.url) },
    GM_getValue: (k, d) => (storage.has('gm:' + k) ? storage.get('gm:' + k) : d),
    GM_setValue: (k, v) => { storage.set('gm:' + k, v) },
    GM_deleteValue: (k) => { storage.delete('gm:' + k) },
    URL, Blob, atob, btoa, TextEncoder, TextDecoder,
    crypto: globalThis.crypto,
    performance: { now: () => 0 },
    MutationObserver: class { observe() {} disconnect() {} },
    alert: () => {}, prompt: () => null, confirm: () => false
  }
  sandbox.window = sandbox
  sandbox.unsafeWindow = sandbox
  sandbox.globalThis = sandbox
  sandbox.self = sandbox
  return { sandbox, menus, httpCalls }
}

console.log('\n[产物启动冒烟]')
const { sandbox, menus } = makeSandbox()
let bootError = null
try {
  vm.runInNewContext(code, sandbox, { filename: 'ShinyColors.user.js', timeout: 20000 })
} catch (e) {
  bootError = e
}
check('启动执行零未捕获异常',
  bootError === null,
  bootError ? `${bootError.name}: ${bootError.message}` : '无异常')

check('GM_registerMenuCommand 被调用', menus.length > 0, `${menus.length} 次`)

const unique = [...new Set(menus)]
const missing = EXPECTED.filter((key) => !unique.some((t) => String(t).includes(key)))
check('注册菜单项至少 10 项', unique.length >= 10, `${unique.length} 项`)
check('包含全部核心菜单项', missing.length === 0, missing.length ? '缺少：' + missing.join('、') : '全覆盖')

// 产物头部版本信息
const headName = (code.match(/\/\/\s*@name\s+(.+)/) || [])[1] || ''
const headVersion = (code.match(/\/\/\s*@version\s+(.+)/) || [])[1] || ''
check('产物带 @name', !!headName.trim(), headName.trim())
check('产物带 @version', !!headVersion.trim(), headVersion.trim())

console.log('\n[启动环检查]')
// 断环后的关键依赖方向：llmPanel 不应 import store/story
const panelSrc = fs.readFileSync(path.join(root, 'src/utils/llmPanel.js'), 'utf8')
check('llmPanel 不导入 store/story', !panelSrc.includes("from '../store/story'"))
check('llmPanel 使用订阅通知', panelSrc.includes('notifyAiHostChange('))

console.log(`\n实际注册菜单（${unique.length} 项）：`)
unique.forEach((t) => console.log('  - ' + t))

if (fails.length) {
  console.log(`\n失败 ${fails.length} 项：${fails.join(' / ')}`)
  process.exit(1)
}
console.log('\n全部通过')
