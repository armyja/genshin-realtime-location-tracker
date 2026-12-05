/**
 * 油猴脚本构建配置。
 *
 * 源码在 `src/` 下按功能分模块;`vite-plugin-monkey` 负责:
 *   · 把 `// ==UserScript==` 元数据块按下面的 `userscript` 选项生成
 *   · 把 ES 模块打包回**单个**文件(油猴脚本只能是单文件)
 *
 * The single-file artifact is generated under the root dist/ directory and is
 * uploaded to GitHub Releases; it is not committed with the source.
 */
import { defineConfig } from 'vite';
import monkey from 'vite-plugin-monkey';
import { readFileSync } from 'node:fs';

// 2026-09-26: version 以前在这里硬编码,和 package.json 各写一份 —— 面板文案都改到
// v0.21.0 了,这里还停在 0.20.0。Tampermonkey 靠 @version 判新旧,版本号不变就永远
// 不提示更新(09-19 加的「已删除点兜底」因此一直没被装上,面板反复报「写不进去」)。
// 现在单一来源:package.json 的 version,改版本只改那一处。
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export default defineConfig({
  plugins: [
    monkey({
      entry: 'src/main.js',
      userscript: {
        name: '原神实时位置追踪助手(米哈游官方 × 空荧 v3)',
        namespace: 'yswb',
        version: pkg.version,
        description:
          '米哈游官方地图(act.mihoyo.com)与空荧酒馆 v3(v3.yuanshen.site):增强面板支持坐标跳转/飞行、' +
          '清单逐跳核对、两图同步、v3 单击标记、标记即入库(带描述与时间)、实时标记同步' +
          '(增量,安卓悬浮框标记后两图自动跟着变;米哈游页还可写回账号)、' +
          '放大显示点位 ID(第一行米哈游ID/第二行 v3 ID)、补米哈游点位描述(服务端)/抓标点、' +
          '本地 SQLite 同步。主世界运行(@grant none),F12 可直接用。',
        author: 'armyja',
        license: 'MIT',
        match: [
          'https://act.mihoyo.com/ys/app/interactive-map/*',
          'https://v3.yuanshen.site/*',
        ],
        'run-at': 'document-idle',
        grant: 'none',
        noframes: true,
      },
      build: {
        fileName: 'yswb.user.js',
      },
    }),
  ],
  // 改造前的产物是可读的(109 KB),调试时能在 F12 里直接看。
  // 这里保持不压缩 —— 打包只是为了让源码能拆成多个文件,不是为了缩小体积。
  build: {
    minify: false,
    outDir: '../../dist/userscript',
    emptyOutDir: true,
  },
});
