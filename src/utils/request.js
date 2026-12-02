const CROSS_DOMAIN_REQ = !!window.GM_xmlhttpRequest

const request = (url, option = {}) => {
  const { method = 'GET', headers, responseType = 'json', data, cors = false, credentials } = option
  if (cors) {
    return fetch(url, {
      body: data,
      headers, method,
      mode: 'cors',
      credentials
    }).then(res => res.json())
  }
  return new Promise((rev, rej) => {
    if (!CROSS_DOMAIN_REQ) {
      return rej(new Error('GM_xmlhttpRequest 不可用'))
    }
    window.GM_xmlhttpRequest({
      method, url, headers, responseType, data,
      onload ({ status, responseText, response, statusText }) {
        if (status >= 200 && status < 300) {
          if (responseType === 'json') {
            // 部分脚本管理器在 responseType=json 时只提供已解析的 response，
            // responseText 为空；此时直接用 response，避免 JSON.parse(undefined)。
            let raw = responseText
            if (raw == null || raw === '') {
              raw = typeof response === 'string' ? response : JSON.stringify(response)
            }
            if (raw == null) return rev(response)
            try {
              rev(JSON.parse(raw))
            } catch (e) {
              rej(new Error(`JSON 解析失败：${String(raw).slice(0, 200)}`))
            }
          } else {
            rev(responseText)
          }
        } else {
          rej(new Error(`HTTP ${status} ${statusText || ''} ${String(responseText || '').slice(0, 200)}`))
        }
      },
      onerror (err) {
        rej(new Error(`网络错误：${err && err.error ? err.error : String(err)}`))
      },
      ontimeout () {
        rej(new Error('GM_xmlhttpRequest 超时'))
      }
    })
  })
}

export default request
