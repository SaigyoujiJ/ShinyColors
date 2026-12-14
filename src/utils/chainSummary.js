import { isHttpHost } from './aiHost'

/**
 * 「当前生效链路」的纯函数描述，便于面板渲染与单元测试。
 *
 * 开源版链路：人工译文 →（合法 ai_host）预生成 AI →（启用自有 LLM）自有 LLM →（彩云可用）彩云
 */
export const describeChain = ({ auto = 'on', aiHost = '', llm = { enabled: false }, caiyun = false } = {}) => {
  const active = auto === 'on'
  const parts = ['人工译文']
  if (isHttpHost(aiHost)) parts.push('预生成 AI')
  if (llm && llm.enabled) parts.push('自有 LLM')
  if (caiyun) parts.push('彩云')
  return { active, parts, text: parts.join(' → ') }
}

export default describeChain
