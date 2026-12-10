<a href="https://www.shiny.fun/ShinyColors.user.js"><img src="https://www.shiny.fun/data/image/banner.jpg?v=2" alt="检查更新"></a>
<p align="center">
<a href="https://github.com/biuuu/ShinyColors/actions/workflows/pages/pages-build-deployment"><img alt="Build Status" src="https://github.com/biuuu/ShinyColors/actions/workflows/pages/pages-build-deployment/badge.svg?branch=gh-pages"></a>
<a href="https://github.com/biuuu/ShinyColors/blob/master/LICENSE"><img alt="GitHub license" src="https://img.shields.io/github/license/biuuu/ShinyColors.svg"></a>
<a href="https://idolmaster.jp/"><img alt="THE IDOLM@STER" src="https://img.shields.io/badge/IDOL-M%40STER-ff779c.svg"></a>
<a href="https://shinycolors.enza.fun/"><img alt="283 Production" src="https://img.shields.io/badge/283-Production-9a77ff.svg"></a>
</p>

---

## 简介
安装插件：[说明](https://github.com/biuuu/ShinyColors/blob/master/src/README.md)

提交翻译：[说明](https://github.com/ShinyGroup/SCTranslationData)

## Devlopment
```bash
# 全局安装 pnpm
npm install -g pnpm

# 用 pnpm 安装模块
pnpm install

# 调试模式：构建用户脚本并启动本地服务（http://127.0.0.1:15944）
pnpm dev

# 调试模式，并打印 updateText 收到的原始文本
pnpm dev-text

# 构建用户脚本
pnpm build

# 运行自有 LLM 行为回归测试
pnpm test
```

### 数据源
译文数据（CSV / 字体 / 图片 / 剧情索引）全部从上游 `https://www.shiny.fun` 读取，
本仓库不包含也不发布数据，因此没有数据打包与发布脚本。

### 模块 id 排查
`src/modules/get-module.js` 依赖上游 `manifest.json` 里的 `moduleId` 定位游戏的 webpack 模块。
游戏改版导致翻译失效时，用 `pnpm dev` 构建后在游戏页面控制台执行 `script/searchModule.js`
（需要 dev 构建暴露的 `unsafeWindow._require`），把输出的 id 与 `script/MODULE_ID.json`
及上游 manifest 的 `moduleId` 对照。

## License
The code is [MIT](https://github.com/biuuu/ShinyColors/blob/master/LICENSE) licensed,
but the translation text has another License. see [details](https://github.com/biuuu/ShinyColors/tree/master/data)

