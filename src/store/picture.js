import fetchData from '../utils/fetch'
import parseCachedMap from '../utils/parseCachedMap'
import { getLocalData, setLocalData } from './index'

let pictureMap = null
export const getPictureMap = async () => {
  if (!pictureMap) {
    // 缓存值必须是键值对数组；上一版写入的 '{}' 会让 new Map(...) 抛 TypeError，
    // 非法缓存一律当作未命中重新拉取，并覆盖掉脏值。
    let map = parseCachedMap(await getLocalData('picture.json'))
    if (!map) {
      const pictureMapData = await fetchData('/picture.json')
      map = new Map(pictureMapData)
      // JSON.stringify(Map) 会得到 '{}'，必须转成数组才能被缓存正确还原
      setLocalData('picture.json', JSON.stringify([...map]))
    }
    pictureMap = map
  }
  return pictureMap
}
