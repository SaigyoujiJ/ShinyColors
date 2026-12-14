import { isHttpHost } from './aiHost'

/**
 * 把当前配置归纳成「实际会走的通道」一句话，供配置面板顶部展示。
 * 纯函数、无依赖，便于单独测试。
 *
 * - 云端已配对并启用：人工译文 → 私人云端 →（允许时）本机 LLM →（允许时）预生成 AI → 彩云
 * - 未启用云端：人工译文 →（合法 ai_host）预生成 AI →（启用时）自有 LLM → 彩云
 */
const describeChain = (state = {}) => {
  const { auto = 'off', cloud = {}, aiHost = '', llm = {}, caiyun = true } = state
  const steps = ['人工译文']
  const cloudOn = !!(cloud.paired && cloud.enabled)
  if (cloudOn) {
    steps.push('私人云端')
    if (cloud.allowLocal && llm.enabled) steps.push('本机 LLM')
    if (cloud.allowUpstream) steps.push('预生成 AI')
  } else {
    if (isHttpHost(aiHost)) steps.push('预生成 AI')
    if (llm.enabled) steps.push('自有 LLM')
  }
  if (caiyun) steps.push('彩云')
  return { text: steps.join(' → '), active: auto === 'on' }
}

export { describeChain }
export default describeChain
