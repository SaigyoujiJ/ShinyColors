/**
 * 云端模块回归：菜单只在已配对时出现、断开即注销、请求超时严格大于 Worker 侧 60s。
 * 运行：node script/verify-cloud-menu.mjs
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const fails = []
const check = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`)
  if (!cond) fails.push(name)
}

// 最小可用的脚本管理器桩：只实现 cloud.js 用到的 4 个 API + 菜单注册
const store = new Map()
const menus = new Map()
let nextId = 1
globalThis.GM_getValue = (key, def) => (store.has(key) ? store.get(key) : def)
globalThis.GM_setValue = (key, value) => { store.set(key, value) }
globalThis.GM_deleteValue = (key) => { store.delete(key) }
globalThis.GM_xmlhttpRequest = () => {}
globalThis.GM_registerMenuCommand = (label) => {
  const id = nextId++
  menus.set(id, label)
  return id
}
globalThis.GM_unregisterMenuCommand = (id) => { menus.delete(id) }

const load = () => import(`${pathToFileURL(path.join(root, 'src/utils/cloud.js')).href}?t=${Date.now()}`)
const cloud = await load()

console.log('\n[菜单只在已配对时注册]')
check('未配对时导入不注册云端菜单', menus.size === 0, `已注册 ${menus.size} 条`)

store.set('sczh:cloud:auth', JSON.stringify({ id: 'dev-1', token: 'x'.repeat(64), name: 'Edge', pairedAt: 1 }))
cloud.refreshCloudMenu()
check('配对后注册恰好 1 条菜单', menus.size === 1, `已注册 ${menus.size} 条`)
const label = [...menus.values()][0] || ''
check('菜单文案为「重新配对」并带设备名', label.includes('重新配对') && label.includes('Edge'), label)

console.log('\n[断开设备后注销]')
const ok = cloud.disconnectCloud()
check('断开返回 true', ok === true)
check('断开后不再有云端菜单', menus.size === 0, `残留 ${menus.size} 条`)
check('断开后设备为空', cloud.getCloudDevice() === null)
check('断开后云端总开关关闭', cloud.cloudConfig().enabled === false)

console.log('\n[超时余量]')
const src = read('src/utils/cloud.js')
const m = src.match(/const REQUEST_TIMEOUT\s*=\s*([^\n]+)/)
const timeout = m ? Function(`"use strict";return (${m[1]})`)() : NaN
check('REQUEST_TIMEOUT 为 75 秒', timeout === 75000, String(timeout))
check('超时严格大于 Worker 上游 60 秒', timeout > 60000)
check('请求源固定为 api.imassc.page', /const CLOUD_ORIGIN = 'https:\/\/api\.imassc\.page'/.test(src))

if (fails.length) {
  console.log(`\n失败 ${fails.length} 项：${fails.join(' / ')}`)
  process.exit(1)
}
console.log('\n全部通过')
