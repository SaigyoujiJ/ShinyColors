import babel from '@rollup/plugin-babel'
import json from '@rollup/plugin-json'
import resolve from '@rollup/plugin-node-resolve'
import cmjs from '@rollup/plugin-commonjs'
import { terser } from 'rollup-plugin-terser'
import { version, scriptVersion } from '../package.json'

// @version 独立于 package.json 的 version，避免油猴发版时触发 fetch.js 跳过本地 manifest 缓存
const banner = `// ==UserScript==
// @name         偶像大师ShinyColors汉化（自有 LLM 兜底版）
// @namespace    https://github.com/SaigyoujiJ/ShinyColors
// @version      ${scriptVersion || version}
// @description  官方数据源 + 本机自有 LLM 兜底；录剧情视频到公开网站请先取得译者同意
// @icon         https://shinycolors.enza.fun/icon_192x192.png
// @author       biuuu (locally modified)
// @match        https://shinycolors.enza.fun/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @connect      sc-api.vernyy.net
// @connect      api.interpreter.caiyunai.com
// @connect      translate.google.cn
// @connect      fanyi.baidu.com
// @connect      *
// @supportURL   https://github.com/biuuu/ShinyColors/issues
// ==/UserScript==`

const plugins = [
  resolve({ preferBuiltins: false }),
  cmjs({ ignore: ['stream'], include: /node_modules/ }),
  json(),
  babel({
    babelHelpers: 'runtime',
    exclude: 'node_modules/**',
    plugins: ['@babel/plugin-transform-runtime', '@babel/plugin-proposal-optional-chaining', '@babel/plugin-proposal-nullish-coalescing-operator'],
    presets: [['@babel/preset-env', {
      modules: false,
      targets: 'last 2 iOS versions'
    }]]
  })
]

if (!process.env.DEV) {
  plugins.push(terser({
    output: {
      comments: function (node, comment) {
        var text = comment.value;
        var type = comment.type;
        if (type == "comment1") {
          // multiline comment
          return /^\s@|\s==\/?UserScript==/i.test(text);
        }
      }
    }
  }))
}

export default {
  input: 'src/main.js',
  plugins,
  output: {
    file: './dist/ShinyColors.user.js',
    format: 'iife',
    name: 'shinycolors_zh',
    banner: banner,
    intro: `const ENVIRONMENT = "${process.env.BUILD === 'development' ? 'development' : ''}";
    const DEV = ${process.env.DEV ? true : false};
    const SHOW_UPDATE_TEXT = ${process.env.TEXT ? true : false};
    const COLLECT_CARD_RATE = ${process.env.CARD ? true : false};`
  }
};
