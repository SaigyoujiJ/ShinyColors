import { getHash } from './fetch'
import config from '../config'

const preload = (src) => {
  const link = document.createElement('link')
  link.setAttribute('rel', 'preload')
  link.setAttribute('href', src)
  link.setAttribute('as', 'font')
  link.setAttribute('type', 'font/woff2')
  link.setAttribute('crossorigin', 'anonymous')
  document.head.appendChild(link)
}

const getPath = (name, hashes) => `/data/font/${name}.woff2?v=${hashes[`font/${name}.woff2`]}`

const addFont = async () => {
  const tag = document.createElement('style')
  const { hashes } = await getHash
  tag.innerHTML = `
  @font-face {
    font-family: "UDKakugo_SmallPr6-B";
    font-display: swap;
    src: url("${config.origin}${getPath('heiti', hashes)}"),
      url("/assets/fonts/primula-UDKakugo_SmallPr6-B.woff2?v=5b98f6814db5b7ff2e73b0bbbd48ebb3");
  }
  @font-face {
    font-family: "HummingStd-E";
    font-display: swap;
    src: url("${config.origin}${getPath('yuanti', hashes)}"),
      url("/assets/fonts/primula-HummingStd-E.woff2?v=57f0e9684ac32d5ed54c567c001eaaaa");
  }
  ::-webkit-scrollbar {
    display: none;
  }
  `
  // font1 / font2 只控制是否注入 preload 链接，没有菜单项，只能通过 URL hash
  // （例如 #font1=off，会经 saveConfig() 持久化到 localStorage['sczh:setting']）
  // 修改；默认值即「两个都预加载」。
  //
  // 关掉不省流量：上面的 @font-face 把远端字体放在首位，游戏自身又使用这两个字体族，
  // 字体在中文文本渲染时一定会被拉取，preload 只改变加载优先级与时机。
  // 关掉的实际代价是首屏中文文本先显示回退字体，再随 font-display: swap 切换。
  if (config.font1 === 'yuanti') {
    preload(`${config.origin}${getPath('yuanti', hashes)}`)
  }
  if (config.font2 === 'heiti') {
    preload(`${config.origin}${getPath('heiti', hashes)}`)
  }

  document.body.appendChild(tag)
}

export default addFont
