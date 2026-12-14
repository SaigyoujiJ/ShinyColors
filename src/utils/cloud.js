/**
 * 云端翻译设备配对与请求模块（P2）。
 *
 * - 固定请求 https://api.imassc.page，绝不向其他源发送设备凭据。
 * - 设备凭据与云端开关仅保存在脚本管理器独立存储（GM_getValue / GM_setValue / GM_deleteValue），
 *   绝不写入 localStorage / sessionStorage / window / DOM，避免泄露给页面脚本。
 * - 配对码通过脚本管理器菜单或安全 prompt 输入，不经页面 DOM 表单。
 * - 脚本管理器缺少必要 GM 权限时自动禁用，cloudConfig().enabled 恒为 false。
 */

const CLOUD_ORIGIN = 'https://api.imassc.page'
const AUTH_KEY = 'sczh:cloud:auth'
const CONFIG_KEY = 'sczh:cloud:config'
// 必须严格大于 Worker 侧 60s 上游超时：客户端先掐断会让已付费的在途请求白花。
const REQUEST_TIMEOUT = 75 * 1000
const CONTROL_TIMEOUT = 15 * 1000

const DEFAULT_CLOUD_CONFIG = Object.freeze({
  enabled: false,
  allowLocal: false,
  allowUpstream: true,
  allowTranslate: true
})

const getGMGetValue = () => (typeof GM_getValue === 'function' ? GM_getValue : null)
const getGMSetValue = () => (typeof GM_setValue === 'function' ? GM_setValue : null)
const getGMDeleteValue = () => (typeof GM_deleteValue === 'function' ? GM_deleteValue : null)
const getGMXhr = () => (typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : null)
const getGMRegisterMenu = () => (typeof GM_registerMenuCommand === 'function' ? GM_registerMenuCommand : null)
const getGMUnregisterMenu = () => (typeof GM_unregisterMenuCommand === 'function' ? GM_unregisterMenuCommand : null)

/** 是否具备云端功能所需的 GM 独立存储与跨域请求能力 */
const isCloudSupported = () => !!(
  getGMGetValue() &&
  getGMSetValue() &&
  getGMDeleteValue() &&
  getGMXhr()
)

const readGMJson = (key) => {
  const getter = getGMGetValue()
  if (!getter) return null
  try {
    const raw = getter(key, '')
    if (!raw) return null
    if (typeof raw === 'object' && !Array.isArray(raw)) return raw
    if (typeof raw === 'string') {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    }
    return null
  } catch (e) {
    return null
  }
}

const writeGMJson = (key, value) => {
  const setter = getGMSetValue()
  if (!setter) return false
  setter(key, JSON.stringify(value))
  return true
}

const deleteGMKey = (key) => {
  const deleter = getGMDeleteValue()
  if (!deleter) return false
  deleter(key)
  return true
}

/** 内部读取完整设备凭据（严禁导出或暴露 token 给页面/调用方） */
const readAuth = () => {
  if (!isCloudSupported()) return null
  const raw = readGMJson(AUTH_KEY)
  if (!raw || typeof raw.token !== 'string' || !raw.token.trim()) return null
  return {
    id: typeof raw.id === 'string' ? raw.id : String(raw.id || ''),
    token: raw.token.trim(),
    name: typeof raw.name === 'string' ? raw.name : '',
    pairedAt: typeof raw.pairedAt === 'number' ? raw.pairedAt : 0
  }
}

const isCloudPaired = () => !!readAuth()

/** 返回不含 token 的设备展示信息 */
const getCloudDevice = () => {
  const auth = readAuth()
  if (!auth) return null
  return {
    id: auth.id,
    name: auth.name,
    pairedAt: auth.pairedAt
  }
}

const changeListeners = new Set()

const onCloudChange = (fn) => {
  if (typeof fn !== 'function') return () => {}
  changeListeners.add(fn)
  return () => changeListeners.delete(fn)
}

const emitCloudChange = () => {
  changeListeners.forEach(fn => {
    try {
      fn()
    } catch (e) {
      // 忽略订阅方异常，避免影响主流程
    }
  })
}

/**
 * 同步读取云端配置。
 * 默认：{ enabled: false, allowLocal: false, allowUpstream: true, allowTranslate: true }
 * 当 GM 能力不可用或尚未配对设备时，enabled 恒为 false。
 */
const cloudConfig = () => {
  if (!isCloudSupported()) {
    return Object.assign({}, DEFAULT_CLOUD_CONFIG)
  }
  const raw = readGMJson(CONFIG_KEY) || {}
  const paired = isCloudPaired()
  return {
    enabled: paired ? raw.enabled === true : false,
    allowLocal: raw.allowLocal === true,
    allowUpstream: raw.allowUpstream !== false,
    allowTranslate: raw.allowTranslate !== false
  }
}

/** 更新云端配置开关并持久化到 GM 独立存储 */
const setCloudConfig = (patch = {}) => {
  if (!isCloudSupported()) return cloudConfig()
  const raw = readGMJson(CONFIG_KEY) || {}
  const paired = isCloudPaired()
  const next = {
    enabled: raw.enabled === true,
    allowLocal: raw.allowLocal === true,
    allowUpstream: raw.allowUpstream !== false,
    allowTranslate: raw.allowTranslate !== false
  }
  if (typeof patch.enabled === 'boolean') {
    next.enabled = paired ? patch.enabled : false
  } else if (!paired) {
    next.enabled = false
  }
  if (typeof patch.allowLocal === 'boolean') next.allowLocal = patch.allowLocal
  if (typeof patch.allowUpstream === 'boolean') next.allowUpstream = patch.allowUpstream
  if (typeof patch.allowTranslate === 'boolean') next.allowTranslate = patch.allowTranslate
  writeGMJson(CONFIG_KEY, next)
  emitCloudChange()
  return cloudConfig()
}

const buildUrl = (path) => {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\r\n\s\\]/.test(path)) {
    throw new Error('非法的云端接口路径')
  }
  const url = `${CLOUD_ORIGIN}${path}`
  try {
    const parsed = new URL(url)
    if (parsed.origin !== CLOUD_ORIGIN) {
      throw new Error('云端接口路径越权')
    }
    return parsed.href
  } catch (e) {
    throw new Error('非法的云端接口路径')
  }
}

const makeHttpError = (status, statusText, res) => {
  let detail = ''
  let data = null
  const raw = typeof res.responseText === 'string'
    ? res.responseText
    : (typeof res.response === 'string' ? res.response : '')
  if (raw) {
    try {
      data = JSON.parse(raw)
      if (data && typeof data === 'object') {
        detail = data.error || data.message || ''
      }
    } catch (e) {
      detail = raw.slice(0, 160)
    }
  } else if (res.response && typeof res.response === 'object') {
    data = res.response
    detail = data.error || data.message || ''
  }
  const suffix = detail ? ` ${String(detail).slice(0, 160)}` : (statusText ? ` ${statusText}` : '')
  const err = new Error(`HTTP ${status}${suffix}`)
  err.status = status
  if (statusText) err.statusText = statusText
  if (data !== null) err.data = data
  return err
}

const parseJsonResponse = (res, status) => {
  if (typeof res.responseText === 'string' && res.responseText.trim() !== '') {
    try {
      return JSON.parse(res.responseText)
    } catch (e) {
      const err = new Error(`云端响应 JSON 解析失败：${res.responseText.slice(0, 160)}`)
      err.status = status
      throw err
    }
  }
  if (res.response != null && typeof res.response === 'object') {
    return res.response
  }
  if (typeof res.response === 'string' && res.response.trim() !== '') {
    try {
      return JSON.parse(res.response)
    } catch (e) {
      const err = new Error(`云端响应 JSON 解析失败：${res.response.slice(0, 160)}`)
      err.status = status
      throw err
    }
  }
  const err = new Error('云端响应为空')
  err.status = status
  throw err
}

const gmPostJson = (path, body, bearerToken, timeout = REQUEST_TIMEOUT) => new Promise((resolve, reject) => {
  const xhr = getGMXhr()
  if (!xhr) {
    const err = new Error('当前脚本管理器不支持 GM_xmlhttpRequest')
    err.status = 0
    return reject(err)
  }
  let url
  try {
    url = buildUrl(path)
  } catch (e) {
    e.status = 0
    return reject(e)
  }

  let payload
  try {
    payload = JSON.stringify(body === undefined || body === null ? {} : body)
  } catch (e) {
    const err = new Error('请求体 JSON 序列化失败')
    err.status = 0
    return reject(err)
  }

  let settled = false
  const finish = (fn, value) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    fn(value)
  }

  const timer = setTimeout(() => {
    const err = new Error(`云端请求超时（${timeout}ms）`)
    err.status = 0
    finish(reject, err)
  }, timeout)

  try {
    xhr({
      method: 'POST',
      url,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${bearerToken}`
      },
      data: payload,
      responseType: 'text',
      anonymous: true,
      timeout,
      onload (res = {}) {
        const status = Number(res.status) || 0
        if (status !== 200) {
          return finish(reject, makeHttpError(status, res.statusText || '', res))
        }
        try {
          finish(resolve, parseJsonResponse(res, status))
        } catch (e) {
          finish(reject, e)
        }
      },
      onerror (e) {
        const msg = e && (e.error || e.message) ? (e.error || e.message) : '网络连接失败'
        const err = new Error(`云端网络错误：${msg}`)
        err.status = 0
        finish(reject, err)
      },
      ontimeout () {
        const err = new Error(`云端请求超时（${timeout}ms）`)
        err.status = 0
        finish(reject, err)
      }
    })
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e))
    if (typeof err.status !== 'number') err.status = 0
    finish(reject, err)
  }
})

/**
 * 异步云端请求（使用已配对设备的 Bearer 凭据）。
 * 接收 '/v1/lookup'、'/v1/translate'、'/v1/status' 等相对路径，
 * POST JSON 至固定源 https://api.imassc.page，返回解析后的 JSON；
 * 非 200 抛出带 status 属性的 Error。
 */
const cloudRequest = async (path, body = {}, options = {}) => {
  if (!isCloudSupported()) {
    const err = new Error('当前脚本管理器不支持云端功能（缺少 GM 权限）')
    err.status = 0
    err.code = 'UNSUPPORTED'
    throw err
  }
  const auth = readAuth()
  if (!auth) {
    const err = new Error('尚未配对云端设备')
    err.status = 0
    err.code = 'UNPAIRED'
    throw err
  }
  const timeout = typeof options.timeout === 'number' && options.timeout > 0
    ? options.timeout
    : REQUEST_TIMEOUT
  return gmPostJson(path, body, auth.token, timeout)
}

const defaultDeviceName = () => {
  try {
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || ''
    const browser = /Edg\//.test(ua) ? 'Edge'
      : /Firefox\//.test(ua) ? 'Firefox'
      : /Chrome\//.test(ua) ? 'Chrome'
      : /Safari\//.test(ua) ? 'Safari' : 'Browser'
    const os = /Windows/.test(ua) ? 'Windows'
      : /Mac OS X/.test(ua) ? 'macOS'
      : /Android/.test(ua) ? 'Android'
      : /iPhone|iPad/.test(ua) ? 'iOS'
      : /Linux/.test(ua) ? 'Linux' : ''
    return os ? `${browser} (${os})` : browser
  } catch (e) {
    return 'ShinyColors Browser'
  }
}

const classifyCloudHint = (err) => {
  const status = err && typeof err.status === 'number' ? err.status : 0
  if (status === 401 || status === 403) return '凭据或配对码无效/已过期，请确认后重新配对'
  if (status === 404) return '云端接口路径不存在，请检查服务端版本'
  if (status === 429) return '请求过于频繁，请稍后再试'
  if (status >= 500) return '云端服务端错误，请稍后重试'
  const msg = err && err.message ? err.message : ''
  if (/超时|timeout/i.test(msg)) return '请求超时：检查网络连通性及服务端状态'
  if (/网络错误|GM_xmlhttpRequest/.test(msg)) return '检查网络连接及脚本管理器的 @connect api.imassc.page 授权'
  return '请检查网络状态或稍后重试'
}

/**
 * 使用一次性配对码向 POST /v1/pair 换取设备 { id, token } 并保存到 GM 独立存储。
 * 返回不含 token 的设备信息 { id, name }。
 */
const pairCloud = async (pairCode, name) => {
  if (!isCloudSupported()) {
    const err = new Error('当前脚本管理器不支持云端配对（缺少 GM 权限）')
    err.status = 0
    err.code = 'UNSUPPORTED'
    throw err
  }
  const code = String(pairCode == null ? '' : pairCode).trim()
  if (!code) {
    const err = new Error('配对码不能为空')
    err.status = 0
    throw err
  }
  const deviceName = String(name == null ? '' : name).trim() || defaultDeviceName()
  const res = await gmPostJson('/v1/pair', { name: deviceName }, code, CONTROL_TIMEOUT)
  if (!res || typeof res !== 'object' || !res.id || typeof res.token !== 'string' || !res.token.trim()) {
    const err = new Error('配对响应缺少有效的 id 或 token')
    err.status = 200
    throw err
  }
  const id = String(res.id)
  writeGMJson(AUTH_KEY, {
    id,
    token: res.token.trim(),
    name: deviceName,
    pairedAt: Date.now()
  })
  // 配对成功后默认启用云端，保留其余子开关
  const prev = readGMJson(CONFIG_KEY) || {}
  writeGMJson(CONFIG_KEY, {
    enabled: true,
    allowLocal: prev.allowLocal === true,
    allowUpstream: prev.allowUpstream !== false,
    allowTranslate: prev.allowTranslate !== false
  })
  refreshCloudMenu()
  emitCloudChange()
  return { id, name: deviceName }
}

/**
 * 通过安全 prompt 输入配对码与设备名完成配对（不经过页面 DOM 输入框）。
 */
const pairCloudPrompt = async () => {
  if (!isCloudSupported()) {
    return {
      ok: false,
      cancelled: false,
      title: '当前环境不支持云端',
      detail: '缺少 GM_getValue / GM_setValue / GM_deleteValue / GM_xmlhttpRequest 权限',
      hint: '请使用支持 GM 存储和跨域的脚本管理器（如 Violentmonkey / Tampermonkey）并更新脚本'
    }
  }
  if (typeof prompt !== 'function') {
    return {
      ok: false,
      cancelled: false,
      title: '无法打开配对输入框',
      detail: '当前环境不支持 prompt',
      hint: ''
    }
  }
  const rawCode = prompt('请输入云端配对码（仅用于向 api.imassc.page 换取设备凭据，不会写入页面存储）', '')
  if (rawCode === null) return { ok: false, cancelled: true, title: '已取消配对', detail: '', hint: '' }
  const pairCode = rawCode.trim()
  if (!pairCode) {
    return { ok: false, cancelled: false, title: '配对未执行', detail: '配对码不能为空', hint: '请重新输入有效的配对码' }
  }
  const existing = getCloudDevice()
  const rawName = prompt('设备名称（用于在云端后台识别本浏览器）', (existing && existing.name) || defaultDeviceName())
  if (rawName === null) return { ok: false, cancelled: true, title: '已取消配对', detail: '', hint: '' }

  const started = Date.now()
  try {
    const device = await pairCloud(pairCode, rawName)
    return {
      ok: true,
      cancelled: false,
      title: '设备配对成功',
      detail: `设备「${device.name}」（ID: ${device.id}）已保存至脚本独立存储，并已启用云端翻译。`,
      hint: '可点击「测试连接」验证云端状态',
      device,
      elapsed: Date.now() - started
    }
  } catch (e) {
    return {
      ok: false,
      cancelled: false,
      title: '设备配对失败',
      detail: e && e.message ? e.message : String(e),
      hint: classifyCloudHint(e),
      elapsed: Date.now() - started
    }
  }
}

/** 断开设备：删除 GM 中的设备凭据并关闭云端总开关 */
const disconnectCloud = () => {
  if (!isCloudSupported()) return false
  deleteGMKey(AUTH_KEY)
  const prev = readGMJson(CONFIG_KEY) || {}
  writeGMJson(CONFIG_KEY, {
    enabled: false,
    allowLocal: prev.allowLocal === true,
    allowUpstream: prev.allowUpstream !== false,
    allowTranslate: prev.allowTranslate !== false
  })
  refreshCloudMenu()
  emitCloudChange()
  return true
}

/**
 * 调用 POST /v1/status {} 测试连接。
 * 期望返回 { name, model, enabled, canTranslate }。
 */
const testCloud = async () => {
  const started = Date.now()
  const fail = (title, detail, hint = '') => ({
    ok: false,
    title,
    detail,
    hint,
    elapsed: Date.now() - started
  })

  if (!isCloudSupported()) {
    return fail(
      '当前环境不支持云端',
      '缺少 GM 存储或跨域权限，云端功能已禁用',
      '请使用支持 GM_getValue / GM_setValue / GM_deleteValue / GM_xmlhttpRequest 的脚本管理器'
    )
  }
  const dev = getCloudDevice()
  if (!dev) {
    return fail('尚未配对设备', '请先通过配对码完成设备配对', '点击「配对设备」或从脚本管理器菜单选择「云端翻译：配对设备」')
  }

  let res
  try {
    res = await cloudRequest('/v1/status', {}, { timeout: CONTROL_TIMEOUT })
  } catch (e) {
    return fail('云端连接失败', e && e.message ? e.message : String(e), classifyCloudHint(e))
  }

  const name = (res && res.name) || dev.name || dev.id
  const model = (res && res.model) || '未指定'
  const enabled = !!(res && res.enabled)
  const canTranslate = !!(res && res.canTranslate)
  const elapsed = Date.now() - started

  const hints = []
  if (!enabled) hints.push('服务端当前已停用该设备')
  if (!canTranslate) hints.push('服务端当前不可执行实时翻译（仅查库）')

  return {
    ok: true,
    title: '云端连接正常',
    detail: [
      `设备：${name}（ID: ${dev.id}）`,
      `云端模型：${model}`,
      `服务端启用：${enabled ? '是' : '否'} · 实时翻译：${canTranslate ? '可用' : '不可用'} · 耗时 ${elapsed}ms`
    ].join('\n'),
    hint: hints.join('；'),
    status: { name, model, enabled, canTranslate },
    elapsed
  }
}

let pairMenuId = null

/** 注册/刷新脚本管理器菜单中的配对入口 */
const refreshCloudMenu = () => {
  const reg = getGMRegisterMenu()
  const unreg = getGMUnregisterMenu()
  const dev = getCloudDevice()
  // 开源默认零配对：没有设备就不注册任何云端菜单，未使用自建服务的用户
  // 不该在脚本菜单里看到入口。断开设备后同样注销既有条目。
  if (!reg || !isCloudSupported() || !dev) {
    if (pairMenuId != null && unreg) {
      try {
        unreg(pairMenuId)
      } catch (e) {
        // 忽略旧菜单注销失败
      }
      pairMenuId = null
    }
    return
  }
  if (pairMenuId != null && unreg) {
    try {
      unreg(pairMenuId)
    } catch (e) {
      // 忽略旧菜单注销失败
    }
    pairMenuId = null
  }
  const label = `云端翻译：重新配对（${dev.name || dev.id}）`
  pairMenuId = reg(label, () => {
    pairCloudPrompt().then(res => {
      if (!res || res.cancelled) return
      const lines = [res.title]
      if (res.detail) lines.push(res.detail)
      if (res.hint) lines.push(`建议：${res.hint}`)
      if (typeof alert === 'function') alert(lines.join('\n'))
    })
  })
}

refreshCloudMenu()

export {
  CLOUD_ORIGIN,
  DEFAULT_CLOUD_CONFIG,
  isCloudSupported,
  isCloudPaired,
  getCloudDevice,
  cloudConfig,
  setCloudConfig,
  cloudRequest,
  pairCloud,
  pairCloudPrompt,
  disconnectCloud,
  testCloud,
  onCloudChange,
  refreshCloudMenu
}
export default cloudRequest
