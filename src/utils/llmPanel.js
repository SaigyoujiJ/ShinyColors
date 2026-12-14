/**
 * 翻译设置面板（开源纯净版）。
 *
 * 只有一条链路：人工译文 →（合法 ai_host）预生成 AI →（启用自有 LLM）自有 LLM →（彩云可用）彩云。
 * 不含任何私人云端代码、域名或权限；所有配置只写 localStorage。
 */
import {
  listProviders, getActiveId, switchProvider, upsertProvider, removeProvider,
  setGlobal, readConfig, testConfig, parseExtraBody,
  THINK_OFF_PRESETS, DEFAULT_EXTRA_BODY,
  BATCH_SIZE, MIN_BATCH_SIZE, MAX_BATCH_SIZE, BATCH_SIZE_PRESETS
} from './myLLM'
import { clear as clearTransCache } from './llmTransCache'
import { describeChain } from './chainSummary'
import { normalizeAiHost, DEFAULT_AI_HOST } from './aiHost'
import config, { saveConfig } from '../config'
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
  #sczh-llm-panel select,
  #sczh-llm-panel input[type="text"],
  #sczh-llm-panel input[type="number"],
  #sczh-llm-panel textarea {
    width: 100%; box-sizing: border-box; border: 1px solid #d7dae3;
    border-radius: 6px; padding: 6px 8px; background: #fff; color: #24262d;
    font-family: inherit; font-size: 13px;
  }
  .sczh-llm-btns { display: flex; gap: 8px; margin-top: 6px; }
  .sczh-llm-btns button { flex: 1; }
  #sczh-llm-panel button {
    border: 1px solid #d7dae3; border-radius: 6px; background: #fff;
    color: #24262d; padding: 6px 10px; cursor: pointer; font-family: inherit; font-size: 13px;
  }
  #sczh-llm-panel button:hover { background: #f2f3f8; }
  #sczh-llm-test, #sczh-ai-host-save { background: #4a7dff; border-color: #4a7dff; color: #fff; }
  #sczh-llm-test:hover, #sczh-ai-host-save:hover { background: #3a6ae6; }
  .sczh-chain {
    background: #f4f7ff; border: 1px solid #d9e2fb; border-radius: 8px;
    padding: 8px 10px; margin-bottom: 10px;
  }
  .sczh-chain.off { background: #fff6e8; border-color: #f3ddb8; }
  #sczh-chain-title { font-weight: 600; }
  #sczh-chain-note { color: #6b7080; font-size: 12px; margin-top: 2px; }
  #sczh-auto-warn {
    display: none; margin-bottom: 10px; padding: 8px 10px; border-radius: 8px;
    background: #fff6e8; border: 1px solid #f3ddb8; color: #8a5a00; font-size: 12px;
  }
  #sczh-auto-warn.show { display: block; }
  #sczh-auto-warn button { margin-top: 6px; }
  .sczh-llm-summary { color: #6b7080; font-size: 12px; word-break: break-all; }
  #sczh-llm-panel details {
    border: 1px solid #e2e4ea; border-radius: 8px; padding: 8px 10px; margin: 10px 0;
  }
  #sczh-llm-panel summary { cursor: pointer; color: #5b6070; font-size: 12px; font-weight: 600; }
  .sczh-sect { border-top: 1px dashed #e2e4ea; margin-top: 12px; padding-top: 10px; }
  .sczh-sect-title { font-weight: 600; margin-bottom: 6px; font-size: 12px; color: #5b6070; }
  .sczh-check { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
  .sczh-check input { margin: 0; }
  #sczh-llm-result {
    margin-top: 10px; padding: 8px 10px; border-radius: 8px; font-size: 12px;
    display: none; word-break: break-all;
  }
  #sczh-llm-result.ok { display: block; background: #eefaf0; border: 1px solid #bfe6c8; color: #1f7a35; }
  #sczh-llm-result.error { display: block; background: #fdeeee; border: 1px solid #f2c6c6; color: #b23b3b; }
  </style>
  <div id="sczh-llm-panel" class="hide">
    <div class="sczh-llm-head">
      <span>翻译设置</span>
      <span class="sczh-llm-close" id="sczh-llm-close">&times;</span>
    </div>
    <div class="sczh-llm-body">
      <div class="sczh-chain" id="sczh-chain">
        <div id="sczh-chain-title"></div>
        <div id="sczh-chain-note"></div>
      </div>
      <div id="sczh-auto-warn">
        机翻总开关未开启，以下配置暂不生效。
        <div><button id="sczh-auto-on">一键开启机翻</button></div>
      </div>

      <div class="sczh-sect" style="border-top:0;margin-top:0;padding-top:0">
        <div class="sczh-sect-title">AI 译文源（ai_host）</div>
        <div class="sczh-llm-row">
          <input type="text" id="sczh-ai-host" placeholder="https://ai.imassc.page" spellcheck="false">
          <div class="sczh-llm-btns">
            <button id="sczh-ai-host-save">保存</button>
            <button id="sczh-ai-host-reset">恢复默认</button>
          </div>
        </div>
      </div>

      <div class="sczh-sect">
        <div class="sczh-sect-title">自有 LLM</div>
        <div class="sczh-llm-row">
          <select id="sczh-llm-provider"></select>
          <div class="sczh-llm-btns">
            <button id="sczh-llm-add">新增</button>
            <button id="sczh-llm-edit">编辑</button>
            <button id="sczh-llm-del">删除</button>
          </div>
        </div>
        <div class="sczh-llm-summary" id="sczh-llm-summary"></div>
        <div class="sczh-check">
          <input type="checkbox" id="sczh-llm-enabled">
          <label for="sczh-llm-enabled">启用自有 LLM</label>
        </div>
        <div class="sczh-llm-btns">
          <button id="sczh-llm-test">测试配置</button>
        </div>
      </div>

      <details id="sczh-llm-advanced">
        <summary>高级设置</summary>
        <div class="sczh-llm-row">
          <label for="sczh-llm-preset">接口预设</label>
          <select id="sczh-llm-preset"></select>
        </div>
        <div class="sczh-llm-row">
          <label for="sczh-llm-temp">temperature</label>
          <input type="number" id="sczh-llm-temp" step="0.1" min="0" max="2">
        </div>
        <div class="sczh-llm-row">
          <label for="sczh-llm-batch-preset">单次翻译行数预设</label>
          <select id="sczh-llm-batch-preset"></select>
        </div>
        <div class="sczh-llm-row">
          <label for="sczh-llm-batch-size">单次翻译行数</label>
          <input type="number" id="sczh-llm-batch-size">
        </div>
        <div class="sczh-llm-row">
          <label for="sczh-llm-extra">额外请求参数（JSON）</label>
          <textarea id="sczh-llm-extra" rows="3" spellcheck="false"></textarea>
        </div>
      </details>

      <div class="sczh-sect">
        <div class="sczh-sect-title">兜底与缓存</div>
        <div class="sczh-check">
          <input type="checkbox" id="sczh-llm-skip">
          <label for="sczh-llm-skip">完全禁用彩云兜底</label>
        </div>
        <div class="sczh-llm-btns">
          <button id="sczh-llm-clear-cache">清除本地译文缓存</button>
        </div>
      </div>

      <div id="sczh-llm-result"></div>
    </div>
  </div>
`

const $ = (id) => document.getElementById(id)

/**
 * 校验并规范化 ai_host。
 * 留空 → 恢复默认；非空必须是 http(s):// 开头且不含空白。
 */
export const validateAiHost = (raw) => normalizeAiHost(raw, DEFAULT_AI_HOST)

const renderResult = (res, kind) => {
  const el = $('sczh-llm-result')
  if (!el) return
  el.className = kind || (res && res.ok ? 'ok' : 'error')
  el.textContent = res && res.text ? res.text : ''
}
const showResult = (res, kind) => renderResult(res, kind)

const renderChain = () => {
  const cfg = readConfig()
  const active = config.auto === 'on'
  const { text } = describeChain({
    auto: config.auto,
    aiHost: config.ai_host,
    llm: { enabled: !!cfg.enabled },
    caiyun: !cfg.skipCaiyun
  })
  const box = $('sczh-chain')
  if (!box) return
  box.classList.toggle('off', !active)
  $('sczh-chain-title').textContent = active
    ? `当前生效链路：${text}`
    : '机翻总开关未开启：目前只有人工译文，以下配置暂不生效。'
  $('sczh-chain-note').textContent = active
    ? '剧情与界面文本都会先查人工译文与预生成 AI，未命中再走下面的实时链路。'
    : '开启后可选择预生成 AI、自有 LLM 或彩云兜底。'
  const warn = $('sczh-auto-warn')
  if (warn) warn.classList.toggle('show', !active)
}

const render = () => {
  const providers = listProviders()
  const activeId = getActiveId()
  const cfg = readConfig()

  const sel = $('sczh-llm-provider')
  sel.innerHTML = ''
  providers.forEach((p) => {
    const opt = document.createElement('option')
    opt.value = p.id
    opt.textContent = p.name || p.baseUrl || p.id
    opt.selected = p.id === activeId
    sel.appendChild(opt)
  })

  const preset = $('sczh-llm-preset')
  preset.innerHTML = ''
  THINK_OFF_PRESETS.forEach((p, index) => {
    const opt = document.createElement('option')
    opt.value = String(index)
    opt.textContent = p.name
    preset.appendChild(opt)
  })

  const batchPreset = $('sczh-llm-batch-preset')
  batchPreset.innerHTML = ''
  BATCH_SIZE_PRESETS.forEach((n) => {
    const opt = document.createElement('option')
    opt.value = String(n)
    opt.textContent = `${n} 行`
    batchPreset.appendChild(opt)
  })

  const active = providers.find((p) => p.id === activeId) || {}
  $('sczh-llm-summary').textContent = active.baseUrl
    ? `${active.baseUrl} · ${active.model || '未指定模型'}`
    : '尚未配置供应商'
  $('sczh-llm-enabled').checked = !!cfg.enabled
  $('sczh-llm-skip').checked = !!cfg.skipCaiyun
  $('sczh-llm-temp').value = cfg.temperature
  $('sczh-llm-batch-size').value = cfg.batchSize || BATCH_SIZE
  $('sczh-llm-extra').value = JSON.stringify(cfg.extraBody || DEFAULT_EXTRA_BODY)
  $('sczh-ai-host').value = config.ai_host || ''
  renderChain()
}

const promptProvider = (existing) => {
  const baseUrl = window.prompt('接口地址（OpenAI 兼容 /v1）', existing?.baseUrl || 'https://api.openai.com/v1')
  if (baseUrl == null) return null
  const model = window.prompt('模型名', existing?.model || '')
  if (model == null) return null
  const apiKey = window.prompt('API Key（留空则保留原值）', '')
  if (apiKey == null) return null
  return {
    ...existing,
    name: existing?.name || model || baseUrl,
    baseUrl: baseUrl.trim(),
    model: model.trim(),
    ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {})
  }
}

const saveExtra = (value) => {
  try {
    const parsed = parseExtraBody(value)
    setGlobal({ extraBody: parsed })
    showResult({ ok: true, text: '额外请求参数已保存' })
    render()
  } catch (e) {
    showResult({ ok: false, text: `JSON 解析失败：${e.message}` })
  }
}

const runTest = async () => {
  showResult({ ok: true, text: '正在测试…' }, 'ok')
  try {
    const res = await testConfig()
    showResult({ ok: !!res.ok, text: res.text || (res.ok ? '连接正常' : '连接失败') })
  } catch (e) {
    showResult({ ok: false, text: `测试失败：${e.message}` })
  }
}

const applyAiHost = (raw) => {
  const checked = validateAiHost(raw)
  if (!checked.ok) {
    showResult({ ok: false, text: checked.error })
    return false
  }
  config.ai_host = checked.value
  saveConfig()
  resetAIStoryCache()
  $('sczh-ai-host').value = checked.value
  renderChain()
  showResult({
    ok: true,
    text: `已更新 AI 译文源为 ${checked.value}，AI 索引缓存已刷新；如之前已缓存过旧机翻译文，建议点击下方「清除本地译文缓存」后再重新进入剧情。`
  })
  return true
}

const bind = () => {
  $('sczh-llm-close').addEventListener('click', () => {
    $('sczh-llm-panel').classList.add('hide')
  })

  $('sczh-auto-on').addEventListener('click', () => {
    config.auto = 'on'
    saveConfig()
    renderChain()
    showResult({ ok: true, text: '机翻总开关已开启' })
  })

  $('sczh-ai-host-save').addEventListener('click', () => {
    applyAiHost($('sczh-ai-host').value)
  })
  $('sczh-ai-host-reset').addEventListener('click', () => {
    applyAiHost(DEFAULT_AI_HOST)
  })

  $('sczh-llm-provider').addEventListener('change', (e) => {
    switchProvider(e.target.value)
    render()
    showResult({ ok: true, text: '已切换供应商' })
  })

  $('sczh-llm-add').addEventListener('click', () => {
    const draft = promptProvider(null)
    if (!draft) return
    const saved = upsertProvider(draft)
    if (saved && saved.id) switchProvider(saved.id)
    render()
    showResult({ ok: true, text: '供应商已新增' })
  })

  $('sczh-llm-edit').addEventListener('click', () => {
    const id = getActiveId()
    const existing = listProviders().find((p) => p.id === id)
    if (!existing) {
      showResult({ ok: false, text: '没有可编辑的供应商' })
      return
    }
    const draft = promptProvider(existing)
    if (!draft) return
    upsertProvider({ ...draft, id })
    render()
    showResult({ ok: true, text: '供应商已更新' })
  })

  $('sczh-llm-del').addEventListener('click', () => {
    const id = getActiveId()
    if (!id) {
      showResult({ ok: false, text: '没有可删除的供应商' })
      return
    }
    removeProvider(id)
    render()
    showResult({ ok: true, text: '供应商已删除' })
  })

  $('sczh-llm-preset').addEventListener('change', (e) => {
    const preset = THINK_OFF_PRESETS[Number(e.target.value)]
    if (!preset) return
    setGlobal({ extraBody: preset.body })
    render()
    showResult({ ok: true, text: `已应用预设：${preset.name}` })
  })

  $('sczh-llm-temp').addEventListener('change', (e) => {
    const value = Number(e.target.value)
    if (!Number.isFinite(value) || value < 0 || value > 2) {
      showResult({ ok: false, text: 'temperature 需在 0 到 2 之间' })
      return
    }
    setGlobal({ temperature: value })
    showResult({ ok: true, text: 'temperature 已保存' })
  })

  const saveBatchSize = (raw) => {
    const value = Number(raw)
    if (!Number.isInteger(value) || value < MIN_BATCH_SIZE || value > MAX_BATCH_SIZE) {
      showResult({ ok: false, text: `单次翻译行数需为 ${MIN_BATCH_SIZE}–${MAX_BATCH_SIZE} 的整数` })
      render()
      return
    }
    setGlobal({ batchSize: value })
    showResult({ ok: true, text: `单次翻译行数已设为 ${value}` })
    render()
  }
  $('sczh-llm-batch-preset').addEventListener('change', (e) => saveBatchSize(e.target.value))
  $('sczh-llm-batch-size').addEventListener('change', (e) => saveBatchSize(e.target.value))

  $('sczh-llm-enabled').addEventListener('change', (e) => {
    setGlobal({ enabled: e.target.checked })
    renderChain()
    showResult({ ok: true, text: e.target.checked ? '已启用自有 LLM' : '已停用自有 LLM' })
  })

  $('sczh-llm-skip').addEventListener('change', (e) => {
    setGlobal({ skipCaiyun: e.target.checked })
    renderChain()
    showResult({ ok: true, text: e.target.checked ? '已禁用彩云兜底' : '已启用彩云兜底' })
  })

  $('sczh-llm-clear-cache').addEventListener('click', () => {
    const count = clearTransCache()
    showResult({ ok: true, text: `已清除 ${count} 条本地译文缓存，重新进入剧情即可重译。` })
  })

  $('sczh-llm-extra').addEventListener('change', (e) => saveExtra(e.target.value))

  $('sczh-llm-test').addEventListener('click', () => { runTest() })
}

let inserted = false
const insert = () => {
  if (inserted) return
  inserted = true
  document.body.insertAdjacentHTML('beforeend', html)
  bind()
}

const openLLMPanel = (options = {}) => {
  insert()
  render()
  $('sczh-llm-panel').classList.remove('hide')
  if (options && options.autoTest) runTest()
}

export { openLLMPanel, runTest, describeChain, applyAiHost }
export default openLLMPanel
