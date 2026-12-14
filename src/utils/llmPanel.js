/**
 * 翻译配置面板：私有云端（自建服务）与本机 LLM 双态。
 * - 未配对时只呈现本机 LLM 配置，远端入口收进「高级设置」底部；
 * - 已配对后出现双 Tab，默认落在「私人云端」；
 * - 顶部常驻「当前生效链路」，机翻总开关关闭时给出提示与一键开启。
 * 所有配置只写 localStorage / 脚本管理器独立存储，不上传。
 */
import {
  listProviders, getActiveId, switchProvider, upsertProvider, removeProvider,
  setGlobal, readConfig, testConfig, parseExtraBody,
  THINK_OFF_PRESETS, DEFAULT_EXTRA_BODY,
  BATCH_SIZE, MIN_BATCH_SIZE, MAX_BATCH_SIZE, BATCH_SIZE_PRESETS
} from './myLLM'
import { clear as clearTransCache } from './llmTransCache'
import {
  CLOUD_ORIGIN, isCloudSupported, getCloudDevice,
  cloudConfig, setCloudConfig, pairCloudPrompt,
  disconnectCloud, testCloud, onCloudChange
} from './cloud'
import config, { saveConfig, setAllGMMenuCommand } from '../config'
import { describeChain } from './chainSummary'
import { normalizeAiHost, DEFAULT_AI_HOST } from './aiHost'
import { resetAIStoryCache } from '../store/story'

const html = `
  <style>
  #sczh-llm-panel {
    position: fixed; top: 20px; right: 20px; width: 400px; max-height: 86vh;
    overflow-y: auto; z-index: 2147483647;
    background: #fff; color: #24262d; border: 1px solid #e2e4ea;
    border-radius: 12px; box-shadow: 0 10px 36px rgba(0,0,0,.24);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    font-size: 13px; line-height: 1.6;
  }
  #sczh-llm-panel.hide { display: none; }
  .sczh-llm-head {
    display: flex; align-items: center; justify-content: space-between;
    padding: 11px 16px; background: #f6f7fb; border-bottom: 1px solid #e2e4ea;
    font-weight: 600; font-size: 14px;
  }
  .sczh-llm-close { cursor: pointer; font-size: 20px; line-height: 1; color: #8a8f9c; }
  .sczh-llm-close:hover { color: #d9534f; }
  .sczh-llm-body { padding: 12px 16px 16px; }
  .sczh-llm-row { margin-bottom: 10px; }
  .sczh-llm-row > label { display: block; margin-bottom: 4px; color: #5b6070; font-size: 12px; }
  .sczh-llm-label { display: block; margin-bottom: 4px; color: #5b6070; font-size: 12px; }
  .sczh-llm-sect { margin-bottom: 10px; }
  #sczh-llm-panel select,
  #sczh-llm-panel input[type="text"],
  #sczh-llm-panel input[type="number"],
  #sczh-llm-panel textarea {
    width: 100%; box-sizing: border-box; border: 1px solid #d7dae3;
    border-radius: 6px; padding: 6px 8px; background: #fff; color: #24262d;
    font-family: inherit; font-size: 13px;
  }
  #sczh-llm-panel textarea { resize: vertical; }
  .sczh-llm-inline { display: flex; gap: 6px; }
  .sczh-llm-inline select { flex: 1; }
  #sczh-llm-panel .sczh-llm-inline input[type="number"] { width: 88px; flex: none; }
  .sczh-llm-btns { display: flex; gap: 6px; }
  .sczh-llm-btns button, .sczh-pane button {
    flex: 1; padding: 6px 4px; border: 1px solid #d7dae3; border-radius: 6px;
    background: #f8f9fc; color: #3b3f4a; font-family: inherit; font-size: 12px;
    cursor: pointer;
  }
  .sczh-llm-btns button:hover, .sczh-pane button:hover { background: #eef1f8; }
  .sczh-pane button:disabled { opacity: .55; cursor: not-allowed; }
  #sczh-llm-test {
    width: 100%; padding: 9px; border: none; border-radius: 6px;
    background: #4a7cf7; color: #fff; font-family: inherit; font-size: 13px;
    font-weight: 600; cursor: pointer;
  }
  #sczh-llm-test:hover { background: #3a68d8; }
  #sczh-llm-test:disabled { background: #9fb4e8; cursor: wait; }
  .sczh-llm-checks label {
    display: flex; align-items: center; gap: 6px;
    margin-bottom: 4px; color: #3b3f4a; font-size: 12px;
  }
  .sczh-llm-result {
    margin-top: 12px; padding: 10px 12px; border-radius: 6px;
    white-space: pre-wrap; word-break: break-word; font-size: 12px; line-height: 1.6;
    display: none;
  }
  .sczh-llm-result.show { display: block; }
  .sczh-llm-result.ok { background: #eaf7ee; color: #1f6b37; border: 1px solid #bfe3cb; }
  .sczh-llm-result.error { background: #fdeceb; color: #a6312b; border: 1px solid #f2c1bd; }
  .sczh-llm-result.info { background: #eef2fb; color: #34518f; border: 1px solid #cdd9f2; }
  .sczh-llm-current { color: #7a8090; font-size: 11px; margin: -4px 0 10px; word-break: break-all; }
  .sczh-llm-tip { color: #8a8f9c; font-size: 11px; margin-top: 10px; }

  /* 当前生效链路 */
  .sczh-chain {
    padding: 9px 12px; margin-bottom: 10px; border-radius: 8px;
    background: #eef4ff; border: 1px solid #d3e2ff; color: #2d4b8f; font-size: 12px;
  }
  .sczh-chain.off { background: #f4f4f6; border-color: #e3e3e8; color: #6b6f7b; }
  .sczh-chain-title { font-weight: 600; }
  .sczh-chain-note { margin-top: 3px; color: #7a8090; font-size: 11px; }
  .sczh-auto-warn {
    display: none; align-items: center; gap: 8px; flex-wrap: wrap;
    padding: 9px 12px; margin-bottom: 10px; border-radius: 8px;
    background: #fff6e5; border: 1px solid #ffdca8; color: #8a5a00; font-size: 12px;
  }
  .sczh-auto-warn.show { display: flex; }
  .sczh-auto-warn button {
    padding: 4px 10px; border: 1px solid #e8b96a; border-radius: 6px;
    background: #fff; color: #8a5a00; font-family: inherit; font-size: 12px; cursor: pointer;
  }
  .sczh-tabs { display: flex; gap: 6px; margin-bottom: 10px; }
  .sczh-tabs.hide { display: none; }
  .sczh-tab {
    flex: 1; padding: 7px 4px; border: 1px solid #d7dae3; border-radius: 8px;
    background: #f8f9fc; color: #5b6070; font-family: inherit; font-size: 12px; cursor: pointer;
  }
  .sczh-tab.active { background: #4a7cf7; border-color: #4a7cf7; color: #fff; font-weight: 600; }
  .sczh-pane.hide { display: none; }
  .sczh-sub {
    font-weight: 600; font-size: 12px; color: #24262d;
    margin: 4px 0 8px; padding-bottom: 4px; border-bottom: 1px solid #eef0f5;
  }
  .sczh-details { margin-top: 6px; border-top: 1px solid #eef0f5; padding-top: 8px; }
  .sczh-details > summary {
    cursor: pointer; color: #5b6070; font-size: 12px; outline: none; user-select: none;
  }
  .sczh-details > summary:hover { color: #4a7cf7; }
  .sczh-details[open] > summary { margin-bottom: 8px; }
  .sczh-advanced-cloud {
    margin-top: 12px; padding-top: 10px; border-top: 1px dashed #e2e4ea;
  }
  .sczh-advanced-cloud.hide { display: none; }
  .sczh-advanced-cloud .sczh-llm-tip { margin-top: 4px; }
  .sczh-fallback {
    margin-top: 14px; padding-top: 12px; border-top: 1px solid #e2e4ea;
  }
  .sczh-fallback-title { font-weight: 600; font-size: 12px; margin-bottom: 8px; }
  .sczh-fallback .hide { display: none; }
  .sczh-cloud-status { color: #5b6070; font-size: 11px; margin-bottom: 8px; word-break: break-all; }
  .sczh-cloud-section label.disabled { color: #9aa0ae; cursor: not-allowed; }
  .sczh-cloud-section input:disabled { opacity: .55; cursor: not-allowed; }
  </style>
  <div id="sczh-llm-panel" class="hide">
    <div class="sczh-llm-head">翻译设置 <span id="sczh-llm-close" class="sczh-llm-close" title="关闭">&times;</span></div>
    <div class="sczh-llm-body">
      <div id="sczh-chain" class="sczh-chain">
        <div class="sczh-chain-title" id="sczh-chain-title">当前生效链路：读取中…</div>
        <div class="sczh-chain-note" id="sczh-chain-note"></div>
      </div>
      <div id="sczh-auto-warn" class="sczh-auto-warn">
        <span>机翻总开关未开启，以下配置暂不生效。</span>
        <button id="sczh-auto-on" type="button">一键开启机翻</button>
      </div>

      <div class="sczh-llm-sect" id="sczh-ai-host-sect" style="margin-bottom:10px">
        <label class="sczh-llm-label" for="sczh-ai-host">AI 译文源（ai_host）</label>
        <input id="sczh-ai-host" class="sczh-llm-input" type="text" spellcheck="false"
          placeholder="https://ai.imassc.page">
        <div class="sczh-llm-btns">
          <button id="sczh-ai-host-save" type="button">保存</button>
          <button id="sczh-ai-host-reset" type="button">恢复默认</button>
        </div>
      </div>

      <div id="sczh-llm-tabs" class="sczh-tabs hide">
        <button id="sczh-tab-cloud" class="sczh-tab" type="button" data-tab="cloud">私人云端</button>
        <button id="sczh-tab-llm" class="sczh-tab" type="button" data-tab="llm">本机 LLM</button>
      </div>

      <div id="sczh-pane-cloud" class="sczh-pane hide sczh-cloud-section">
        <div class="sczh-sub">私人云端</div>
        <div id="sczh-cloud-status" class="sczh-cloud-status"></div>
        <div class="sczh-llm-row sczh-llm-btns">
          <button id="sczh-cloud-test" type="button">测试连接</button>
          <button id="sczh-cloud-pair" type="button">重新配对</button>
          <button id="sczh-cloud-disconnect" type="button">断开设备</button>
        </div>
        <div class="sczh-llm-row sczh-llm-checks">
          <label id="sczh-cloud-enabled-label"><input id="sczh-cloud-enabled" type="checkbox"> 启用云端翻译</label>
          <label id="sczh-cloud-translate-label"><input id="sczh-cloud-allow-translate" type="checkbox"> 允许云端实时翻译（关闭则仅查云端缓存）</label>
        </div>
        <div id="sczh-cloud-result" class="sczh-llm-result"></div>
      </div>

      <div id="sczh-pane-llm" class="sczh-pane">
        <div class="sczh-sub">本机 LLM</div>
        <div class="sczh-llm-row">
          <label for="sczh-llm-provider">当前供应商（选择即保存）</label>
          <select id="sczh-llm-provider"></select>
        </div>
        <div class="sczh-llm-row sczh-llm-btns">
          <button id="sczh-llm-add" type="button">新增供应商</button>
          <button id="sczh-llm-edit" type="button">编辑当前</button>
          <button id="sczh-llm-del" type="button">删除当前</button>
        </div>
        <div id="sczh-llm-current" class="sczh-llm-current"></div>
        <div class="sczh-llm-row sczh-llm-checks">
          <label><input id="sczh-llm-enabled" type="checkbox"> 启用自有 LLM</label>
        </div>
        <div class="sczh-llm-row">
          <button id="sczh-llm-test" type="button">测试配置</button>
        </div>
        <div id="sczh-llm-result" class="sczh-llm-result"></div>
        <details class="sczh-details" id="sczh-llm-advanced">
          <summary>高级设置</summary>
          <div class="sczh-llm-row">
            <label for="sczh-llm-preset">接口预设（默认 OpenAI 兼容）</label>
            <select id="sczh-llm-preset"></select>
          </div>
          <div class="sczh-llm-row">
            <label for="sczh-llm-extra">额外请求参数（JSON，保存于当前供应商）</label>
            <textarea id="sczh-llm-extra" rows="2" spellcheck="false"></textarea>
          </div>
          <div class="sczh-llm-row">
            <label for="sczh-llm-temp">temperature</label>
            <input id="sczh-llm-temp" type="number" min="0" max="2" step="0.1">
          </div>
          <div class="sczh-llm-row">
            <label for="sczh-llm-batch-preset">单次翻译行数（默认 ${BATCH_SIZE} 行，${MIN_BATCH_SIZE}-${MAX_BATCH_SIZE}）</label>
            <div class="sczh-llm-inline">
              <select id="sczh-llm-batch-preset"></select>
              <input id="sczh-llm-batch-size" type="number" min="${MIN_BATCH_SIZE}" max="${MAX_BATCH_SIZE}" step="1">
            </div>
          </div>
          <div class="sczh-advanced-cloud hide" id="sczh-cloud-advanced">
            <div class="sczh-llm-tip">私人云端同步（自建服务）</div>
            <button id="sczh-cloud-advanced-pair" type="button">配对设备</button>
            <div class="sczh-llm-tip" id="sczh-cloud-advanced-tip"></div>
          </div>
        </details>
      </div>

      <div class="sczh-fallback" id="sczh-fallback">
        <div class="sczh-fallback-title">兜底与缓存</div>
        <div class="sczh-llm-checks">
          <label id="sczh-fb-local-label" class="hide"><input id="sczh-fb-allow-local" type="checkbox"> 缺失时允许回退本机 LLM（需同时启用本机 LLM）</label>
          <label id="sczh-fb-upstream-label" class="hide"><input id="sczh-fb-allow-upstream" type="checkbox"> 云端未命中时允许上游 AI 预生成</label>
          <label><input id="sczh-llm-skip" type="checkbox"> 完全禁用彩云兜底</label>
        </div>
        <div class="sczh-llm-row" style="margin-top:8px">
          <button id="sczh-llm-clear-cache" type="button">清除本地译文缓存</button>
        </div>
      </div>
    </div>
  </div>
  `

let inserted = false
let panel = null
let cloudBusy = false
let activeTab = 'llm'

const $ = (id) => document.getElementById(id)

/** 未配对 = 没有可用设备；开源用户默认永远走这条分支 */
const isPaired = () => isCloudSupported() && !!getCloudDevice()

const renderResultTo = (el, res, kind) => {
  if (!el) return
  const tag = kind === 'info' ? '提示' : (res.ok ? '成功' : '失败')
  const lines = [`[${tag}] ${res.title}`]
  if (res.detail) lines.push(res.detail)
  if (res.hint) lines.push(`建议：${res.hint}`)
  if (!res.ok && typeof res.elapsed === 'number') lines.push(`耗时：${res.elapsed}ms`)
  el.textContent = lines.join('\n')
  el.className = `sczh-llm-result show ${kind || (res.ok ? 'ok' : 'error')}`
}

const showResult = (res, kind) => renderResultTo($('sczh-llm-result'), res, kind)
const showCloudResult = (res, kind) => renderResultTo($('sczh-cloud-result'), res, kind)

/**
 * 把反馈写到当前可见 Tab 的结果区。跨 Tab 的按钮（一键开启、兜底开关、
 * 清除缓存、配对失败）如果写死某个结果区，提示会落在隐藏面板里看不见。
 */
const showActiveResult = (res, kind) => {
  if (isPaired() && activeTab === 'cloud') showCloudResult(res, kind)
  else showResult(res, kind)
}

const renderChain = () => {
  const c = readConfig()
  const cc = cloudConfig()
  const { text, active } = describeChain({
    auto: config.auto,
    aiHost: config.ai_host,
    cloud: { paired: isPaired(), ...cc },
    llm: { enabled: !!c.enabled },
    caiyun: !c.skipCaiyun
  })
  const box = $('sczh-chain')
  box.classList.toggle('off', !active)
  $('sczh-chain-title').textContent = active
    ? `当前生效链路：${text}`
    : '机翻总开关未开启：目前只有人工译文，以下配置暂不生效。'
  $('sczh-chain-note').textContent = active
    ? '开启云端后，剧情与界面对话缺漏文本均会先查上游译文，缺失部分再走云端补译。'
    : '开启后可选择私人云端或本机 LLM；界面零碎文本同样先查上游译文，缺失部分再走所选链路。'
  $('sczh-auto-warn').classList.toggle('show', !active)
}

const renderCloud = () => {
  const supported = isCloudSupported()
  const device = supported ? getCloudDevice() : null
  const cc = cloudConfig()

  const statusEl = $('sczh-cloud-status')
  if (statusEl) {
    if (!supported) {
      statusEl.textContent = '当前脚本管理器不支持 GM 存储/跨域权限，云端功能已禁用。'
    } else if (device) {
      statusEl.textContent = `已配对 · 设备「${device.name || '未命名'}」（ID: ${device.id}） · ${CLOUD_ORIGIN}`
    } else {
      statusEl.textContent = '未配对 · 请先配对设备以启用云端翻译'
    }
  }

  const pairBtn = $('sczh-cloud-pair')
  const testBtn = $('sczh-cloud-test')
  const discBtn = $('sczh-cloud-disconnect')
  if (pairBtn) {
    pairBtn.textContent = device ? '重新配对' : '配对设备'
    pairBtn.disabled = !supported || cloudBusy
  }
  if (testBtn) testBtn.disabled = !supported || !device || cloudBusy
  if (discBtn) discBtn.disabled = !supported || !device || cloudBusy

  const setCheck = (inputId, labelId, checked, disabled) => {
    const input = $(inputId)
    const label = $(labelId)
    if (!input) return
    input.checked = !!checked
    input.disabled = !!disabled
    if (label) label.classList.toggle('disabled', !!disabled)
  }

  setCheck('sczh-cloud-enabled', 'sczh-cloud-enabled-label', cc.enabled, !supported || !device)
  setCheck('sczh-cloud-allow-translate', 'sczh-cloud-translate-label', cc.allowTranslate, !supported)
  setCheck('sczh-fb-allow-local', 'sczh-fb-local-label', cc.allowLocal, !supported)
  setCheck('sczh-fb-allow-upstream', 'sczh-fb-upstream-label', cc.allowUpstream, !supported)

  // 云端兜底项只在「已配对且启用云端」时才有意义
  const cloudFallback = !!device && cc.enabled
  const localLabel = $('sczh-fb-local-label')
  const upstreamLabel = $('sczh-fb-upstream-label')
  if (localLabel) localLabel.classList.toggle('hide', !cloudFallback)
  if (upstreamLabel) upstreamLabel.classList.toggle('hide', !cloudFallback)

  const advancedTip = $('sczh-cloud-advanced-tip')
  if (advancedTip) {
    advancedTip.textContent = supported
      ? '配对码通过安全弹窗输入，凭据只存脚本管理器的独立存储。'
      : '当前脚本管理器缺少 GM 存储/跨域权限，无法配对。'
  }
  const advancedPair = $('sczh-cloud-advanced-pair')
  if (advancedPair) advancedPair.disabled = !supported || cloudBusy
}

const applyView = () => {
  const paired = isPaired()
  const tabs = $('sczh-llm-tabs')
  const cloudPane = $('sczh-pane-cloud')
  const llmPane = $('sczh-pane-llm')
  const advancedCloud = $('sczh-cloud-advanced')
  const tabCloud = $('sczh-tab-cloud')
  const tabLlm = $('sczh-tab-llm')

  if (!paired && activeTab === 'cloud') activeTab = 'llm'
  tabs.classList.toggle('hide', !paired)
  cloudPane.classList.toggle('hide', !paired || activeTab !== 'cloud')
  llmPane.classList.toggle('hide', paired && activeTab === 'cloud')
  if (advancedCloud) advancedCloud.classList.toggle('hide', paired)
  if (tabCloud) tabCloud.classList.toggle('active', paired && activeTab === 'cloud')
  if (tabLlm) tabLlm.classList.toggle('active', !paired || activeTab === 'llm')
}

const setActiveTab = (tab) => {
  activeTab = tab === 'cloud' && isPaired() ? 'cloud' : 'llm'
  applyView()
  renderCloud()
}

const render = () => {
  const c = readConfig()
  const providers = listProviders()

  const sel = $('sczh-llm-provider')
  sel.innerHTML = ''
  providers.forEach(p => {
    const opt = document.createElement('option')
    opt.value = p.id
    opt.textContent = p.name
    sel.appendChild(opt)
  })
  sel.value = getActiveId()

  const preset = $('sczh-llm-preset')
  preset.innerHTML = ''
  THINK_OFF_PRESETS.forEach((p, index) => {
    const opt = document.createElement('option')
    opt.value = String(index)
    opt.textContent = p.label
    preset.appendChild(opt)
  })
  const custom = document.createElement('option')
  custom.value = 'custom'
  custom.textContent = '自定义（直接编辑下方 JSON）'
  preset.appendChild(custom)
  const matched = THINK_OFF_PRESETS.findIndex(p => p.value === c.extraBody)
  preset.value = matched > -1 ? String(matched) : 'custom'

  $('sczh-llm-extra').value = c.extraBody || DEFAULT_EXTRA_BODY
  $('sczh-llm-temp').value = String(c.temperature)

  const batchPreset = $('sczh-llm-batch-preset')
  batchPreset.innerHTML = ''
  BATCH_SIZE_PRESETS.forEach(n => {
    const opt = document.createElement('option')
    opt.value = String(n)
    opt.textContent = n === BATCH_SIZE ? `${n} 行（默认）` : `${n} 行`
    batchPreset.appendChild(opt)
  })
  const batchCustom = document.createElement('option')
  batchCustom.value = 'custom'
  batchCustom.textContent = '自定义'
  batchPreset.appendChild(batchCustom)
  const batchSize = c.batchSize || BATCH_SIZE
  batchPreset.value = BATCH_SIZE_PRESETS.includes(batchSize) ? String(batchSize) : 'custom'
  $('sczh-llm-batch-size').value = String(batchSize)

  $('sczh-llm-enabled').checked = !!c.enabled
  $('sczh-llm-skip').checked = !!c.skipCaiyun
  $('sczh-llm-current').textContent = `当前：${c.baseUrl} · ${c.model}`
  $('sczh-ai-host').value = config.ai_host || ''

  renderChain()
  applyView()
  renderCloud()
}

const promptProvider = (existing) => {
  const name = prompt('供应商名称', existing ? existing.name : '新供应商')
  if (name === null) return null
  const baseUrl = prompt('BaseURL（OpenAI 兼容，末尾不要带斜杠）',
    existing ? existing.baseUrl : 'https://api.openai.com/v1')
  if (baseUrl === null) return null
  const apiKey = prompt('API Key（留空 = 由后端代理持有密钥）', existing ? existing.apiKey : '')
  if (apiKey === null) return null
  const model = prompt('模型名', existing ? existing.model : 'gpt-4o-mini')
  if (model === null) return null
  const data = {
    name: name.trim() || '未命名',
    baseUrl: baseUrl.trim().replace(/\/$/, ''),
    apiKey: apiKey.trim(),
    model: model.trim(),
    extraBody: existing ? existing.extraBody : DEFAULT_EXTRA_BODY
  }
  if (existing) data.id = existing.id
  return data
}

const saveExtra = (value) => {
  const c = readConfig()
  const parsed = parseExtraBody(value)
  if (parsed.error) {
    showResult({ ok: false, title: '额外参数未保存', detail: parsed.error, hint: '修正 JSON 后重新编辑' }, 'error')
    return false
  }
  upsertProvider({ id: c.providerId, extraBody: value })
  const desc = value === '{}' ? '仅发送 OpenAI 标准字段（不注入厂商私有开关）' : `接口额外参数：${value}`
  showResult({ ok: true, title: '已保存', detail: `「${c.name}」${desc}` }, 'info')
  return true
}

const runTest = async () => {
  const btn = $('sczh-llm-test')
  btn.disabled = true
  btn.textContent = '测试中…'
  showResult({ ok: true, title: '测试中', detail: '正在使用当前供应商发起一次真实翻译请求…' }, 'info')
  try {
    const res = await testConfig()
    showResult(res, res.ok ? 'ok' : 'error')
  } catch (e) {
    showResult({
      ok: false,
      title: '测试流程异常',
      detail: e && e.message ? e.message : String(e),
      hint: '查看控制台完整堆栈'
    }, 'error')
  } finally {
    btn.disabled = false
    btn.textContent = '测试配置'
  }
}

/**
 * 保存 / 重置 AI 译文源。成功后必须清掉 AI 索引内存缓存，否则仍会命中旧源。
 */
const applyAiHost = (raw) => {
  const checked = normalizeAiHost(raw, DEFAULT_AI_HOST)
  if (!checked.ok) {
    showActiveResult({ ok: false, text: checked.error }, 'error')
    return false
  }
  config.ai_host = checked.value
  saveConfig()
  resetAIStoryCache()
  $('sczh-ai-host').value = checked.value
  renderChain()
  showActiveResult({
    ok: true,
    text: `已更新 AI 译文源为 ${checked.value}，AI 索引缓存已刷新；如之前已缓存过旧机翻译文，建议点击下方「清除本地译文缓存」后再重新进入剧情。`
  }, 'info')
  return true
}

const runPair = async () => {
  if (cloudBusy) return
  cloudBusy = true
  renderCloud()
  try {
    const res = await pairCloudPrompt()
    if (res && !res.cancelled) {
      const kind = res.ok ? 'ok' : 'error'
      if (isPaired()) {
        // 配对成功：切到云端 Tab，反馈写进云端结果区
        activeTab = 'cloud'
        applyView()
        renderCloud()
        showCloudResult(res, kind)
      } else {
        // 仍未配对：云端面板不可见，反馈必须落在当前可见的结果区
        showActiveResult(res, kind)
      }
    }
  } catch (e) {
    showActiveResult({
      ok: false,
      title: '配对流程异常',
      detail: e && e.message ? e.message : String(e)
    }, 'error')
  } finally {
    cloudBusy = false
    renderCloud()
    renderChain()
    applyView()
  }
}

const bind = () => {
  $('sczh-llm-close').addEventListener('click', () => panel.classList.add('hide'))

  $('sczh-tab-cloud').addEventListener('click', () => setActiveTab('cloud'))
  $('sczh-tab-llm').addEventListener('click', () => setActiveTab('llm'))

  $('sczh-ai-host-save').addEventListener('click', () => {
    applyAiHost($('sczh-ai-host').value)
  })
  $('sczh-ai-host-reset').addEventListener('click', () => {
    applyAiHost(DEFAULT_AI_HOST)
  })

  $('sczh-auto-on').addEventListener('click', () => {
    config.auto = 'on'
    saveConfig()
    if (typeof setAllGMMenuCommand === 'function') setAllGMMenuCommand()
    render()
    showActiveResult({ ok: true, title: '已开启机翻', detail: '机翻总开关已打开，上面的配置立即生效。' }, 'info')
  })

  $('sczh-llm-provider').addEventListener('change', (e) => {
    if (!switchProvider(e.target.value)) return
    render()
    const c = readConfig()
    showResult({
      ok: true,
      title: '已切换供应商',
      detail: `当前：${c.name} · ${c.model}\n选择已保存到本机，立即生效。`
    }, 'info')
  })

  $('sczh-llm-add').addEventListener('click', () => {
    const data = promptProvider(null)
    if (!data) return
    const item = upsertProvider(data)
    switchProvider(item.id)
    render()
    showResult({ ok: true, title: '已新增供应商', detail: `「${item.name}」已保存并设为当前。` }, 'info')
  })

  $('sczh-llm-edit').addEventListener('click', () => {
    const id = getActiveId()
    const current = listProviders().find(p => p.id === id)
    if (!current) return
    const data = promptProvider(current)
    if (!data) return
    upsertProvider(data)
    render()
    showResult({ ok: true, title: '已保存', detail: `「${data.name}」的配置已更新。` }, 'info')
  })

  $('sczh-llm-del').addEventListener('click', () => {
    const id = getActiveId()
    const current = listProviders().find(p => p.id === id)
    if (!current) return
    if (!confirm(`确认删除供应商「${current.name}」？`)) return
    if (!removeProvider(id)) {
      showResult({ ok: false, title: '无法删除', detail: '至少需要保留一个供应商。' }, 'error')
      return
    }
    render()
    showResult({ ok: true, title: '已删除', detail: '已自动切换到剩余的供应商。' }, 'info')
  })

  $('sczh-llm-preset').addEventListener('change', (e) => {
    if (e.target.value === 'custom') return
    const preset = THINK_OFF_PRESETS[Number(e.target.value)]
    if (!preset) return
    $('sczh-llm-extra').value = preset.value
    saveExtra(preset.value)
  })

  $('sczh-llm-extra').addEventListener('change', (e) => saveExtra(e.target.value.trim()))

  $('sczh-llm-temp').addEventListener('change', (e) => {
    const value = Number(e.target.value)
    if (!isFinite(value) || value < 0 || value > 2) {
      showResult({ ok: false, title: 'temperature 未保存', detail: '请输入 0 到 2 之间的数值。' }, 'error')
      render()
      return
    }
    setGlobal({ temperature: value })
    showResult({ ok: true, title: '已保存', detail: `temperature = ${value}` }, 'info')
  })

  const saveBatchSize = (raw) => {
    const value = Number(raw)
    if (!Number.isInteger(value) || value < MIN_BATCH_SIZE || value > MAX_BATCH_SIZE) {
      showResult({
        ok: false,
        title: '单次翻译行数未保存',
        detail: `请输入 ${MIN_BATCH_SIZE} 到 ${MAX_BATCH_SIZE} 之间的整数。`
      }, 'error')
      render()
      return
    }
    setGlobal({ batchSize: value })
    render()
    showResult({ ok: true, title: '已保存', detail: `单次翻译行数 = ${value} 行` }, 'info')
  }

  $('sczh-llm-batch-preset').addEventListener('change', (e) => {
    if (e.target.value === 'custom') {
      $('sczh-llm-batch-size').focus()
      return
    }
    saveBatchSize(e.target.value)
  })

  $('sczh-llm-batch-size').addEventListener('change', (e) => saveBatchSize(e.target.value))

  $('sczh-llm-enabled').addEventListener('change', (e) => {
    setGlobal({ enabled: e.target.checked })
    renderChain()
    showResult({ ok: true, title: '已保存', detail: `自有 LLM：${e.target.checked ? '启用' : '停用'}` }, 'info')
  })

  $('sczh-llm-skip').addEventListener('change', (e) => {
    setGlobal({ skipCaiyun: e.target.checked })
    renderChain()
    showActiveResult({
      ok: true,
      title: '已保存',
      detail: e.target.checked ? '已完全禁用彩云，机翻只走自有大模型。' : '自有大模型优先，失败后才用彩云兜底。'
    }, 'info')
  })

  $('sczh-llm-test').addEventListener('click', runTest)

  $('sczh-llm-clear-cache').addEventListener('click', () => {
    const n = clearTransCache()
    showActiveResult({
      ok: true,
      title: '已清除',
      detail: n > 0
        ? `已清除 ${n} 段本地保存的机翻译文，下次进入这些剧情会重新翻译。`
        : '当前没有本地保存的机翻译文。'
    }, 'info')
  })

  $('sczh-cloud-pair').addEventListener('click', runPair)
  $('sczh-cloud-advanced-pair').addEventListener('click', runPair)

  $('sczh-cloud-test').addEventListener('click', async () => {
    if (cloudBusy) return
    cloudBusy = true
    const btn = $('sczh-cloud-test')
    btn.textContent = '测试中…'
    renderCloud()
    showCloudResult({ ok: true, title: '测试中', detail: `正在连接 ${CLOUD_ORIGIN} …` }, 'info')
    try {
      const res = await testCloud()
      showCloudResult(res, res.ok ? 'ok' : 'error')
    } catch (e) {
      showCloudResult({
        ok: false,
        title: '连接测试异常',
        detail: e && e.message ? e.message : String(e)
      }, 'error')
    } finally {
      cloudBusy = false
      btn.textContent = '测试连接'
      renderCloud()
    }
  })

  $('sczh-cloud-disconnect').addEventListener('click', () => {
    const dev = getCloudDevice()
    if (!dev) return
    if (!confirm(`确认断开云端设备「${dev.name || dev.id}」？本地保存的设备凭据将被立即清除。`)) return
    disconnectCloud()
    activeTab = 'llm'
    render()
    showResult({
      ok: true,
      title: '已断开设备',
      detail: '设备凭据已从脚本管理器独立存储删除，云端翻译已关闭。'
    }, 'info')
  })

  $('sczh-cloud-enabled').addEventListener('change', (e) => {
    const next = setCloudConfig({ enabled: e.target.checked })
    renderCloud()
    renderChain()
    showCloudResult({ ok: true, title: '已保存', detail: `云端翻译：${next.enabled ? '启用' : '停用'}` }, 'info')
  })

  $('sczh-cloud-allow-translate').addEventListener('change', (e) => {
    const next = setCloudConfig({ allowTranslate: e.target.checked })
    renderCloud()
    showCloudResult({
      ok: true,
      title: '已保存',
      detail: next.allowTranslate ? '已允许云端实时翻译。' : '已关闭云端实时翻译，仅查询云端已有译文。'
    }, 'info')
  })

  $('sczh-fb-allow-upstream').addEventListener('change', (e) => {
    const next = setCloudConfig({ allowUpstream: e.target.checked })
    renderCloud()
    renderChain()
    showActiveResult({
      ok: true,
      title: '已保存',
      detail: `上游 AI 预生成译文：${next.allowUpstream ? '允许' : '禁用'}`
    }, 'info')
  })

  $('sczh-fb-allow-local').addEventListener('change', (e) => {
    const next = setCloudConfig({ allowLocal: e.target.checked })
    renderCloud()
    renderChain()
    showActiveResult({
      ok: true,
      title: '已保存',
      detail: `回退本机自有 LLM：${next.allowLocal ? '允许' : '禁用'}`
    }, 'info')
  })

  onCloudChange(() => {
    if (!inserted) return
    renderCloud()
    renderChain()
    applyView()
  })
}

const insert = () => {
  const host = document.body || document.documentElement
  host.insertAdjacentHTML('beforeend', html)
  panel = $('sczh-llm-panel')
  bind()
  inserted = true
}

/** @param {{autoTest?: boolean}} options 打开面板；autoTest=true 时切到本机 LLM 并自动测试 */
const openLLMPanel = (options = {}) => {
  if (!inserted) insert()
  panel.classList.remove('hide')
  activeTab = isPaired() && !options.autoTest ? 'cloud' : 'llm'
  render()
  if (options.autoTest) runTest()
}

export { openLLMPanel, runTest, describeChain }
export default openLLMPanel
