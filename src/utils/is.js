/**
 * lodash 同名函数的等价实现（叶子模块，无依赖，可被 config.js 直接引用，避免循环依赖）。
 *
 * 替换依据：全仓库 5 个调用点全部作用于 `JSON.parse` 产物或 `typeof` 判定，
 * 不存在 String / Boolean 包装对象，因此 isString / isBoolean 用 typeof 即可。
 *
 * isPlainObject 保留 lodash 的关键语义（拒绝数组、类实例、自定义原型），
 * 以免后续调用点换成非 JSON 来源时行为悄悄改变。跨 realm 对象（iframe / 其它窗口）
 * 不在支持范围内，本仓库不存在此类输入。
 */

export const isString = (v) => typeof v === 'string'

export const isBoolean = (v) => typeof v === 'boolean'

export const isPlainObject = (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === null || proto === Object.prototype
}
