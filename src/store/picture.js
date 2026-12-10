import fetchData from '../utils/fetch'
import { getLocalData, setLocalData } from './index'

let pictureMap = null
export const getPictureMap = async () => {
  if (!pictureMap) {
    let pictureMapStr = await getLocalData('picture.json')
    if (!pictureMapStr) {
      const pictureMapData = await fetchData('/picture.json')
      pictureMap = new Map(pictureMapData)
      // JSON.stringify(Map) 会得到 '{}'，二次加载时 new Map(JSON.parse('{}')) 直接抛
      // TypeError，导致 resourceHook 整个中断、图片替换在首次加载后永久失效。必须转成数组。
      setLocalData('picture.json', JSON.stringify([...pictureMap]))
    } else {
      pictureMap = new Map(JSON.parse(pictureMapStr))
    }
  }
  return pictureMap
}