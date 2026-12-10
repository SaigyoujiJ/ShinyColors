/**
 * 把缓存里的 JSON 字符串还原成 Map，形状不合法时返回 null。
 *
 * 缓存值的约定是 JSON.stringify([...map])，即键值对数组。
 * 上一版 store/picture.js 写的是 JSON.stringify(map)，得到 '{}'，而且 hash 照常记录，
 * 于是这份脏值会命中缓存分支，new Map(JSON.parse('{}')) 直接抛 TypeError，
 * 导致 modules/resourse.js 的 resourceHook 整个中断、图片替换在首次加载后永久失效。
 * 升级迁移会把旧缓存原样搬过来，所以读取侧必须自证形状，非法值一律当作未命中。
 */
const parseCachedMap = (str) => {
  if (!str) return null
  try {
    const data = JSON.parse(str)
    if (!Array.isArray(data)) return null
    return new Map(data)
  } catch (e) {
    return null
  }
}

export default parseCachedMap
