# 地图用户脚本

此模块是地图页面增强脚本的模块化源码。Vite 和 `vite-plugin-monkey` 会将多个模块编译成一个可安装的 `.user.js` 文件。生成文件写入被 Git 忽略的根目录 `dist/userscript/`，并通过 GitHub Releases 发布，不提交到源码树。

## 构建

需要 Node.js 20 或更新版本。

```sh
npm ci
npm run build
```

使用 Tampermonkey 安装生成的 `dist/userscript/yswb.user.js`。脚本连接 `127.0.0.1:8787` 的本地点位 API 和 `127.0.0.1:8789` 的定位服务，不会打包地图数据或游戏素材。

仓库许可证适用于此源码。脚本的 `@license` 元数据与根目录 MIT 许可证保持一致。
