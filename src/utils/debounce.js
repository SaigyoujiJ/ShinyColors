/**
 * 仅尾部触发的防抖（叶子模块，无依赖）。
 *
 * 替换 lodash/debounce 的依据：三个调用点（剧情提取按钮、机翻提示、双语浮层）
 * 都只用默认行为——尾部触发、无 leading、无 maxWait、不使用 cancel / flush。
 * 对这些用法，本实现与 lodash 行为一致，并保留 this 绑定。
 */

const debounce = (fn, wait = 0) => {
  let timer = null
  return function (...args) {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      fn.apply(this, args)
    }, wait)
  }
}

export default debounce
