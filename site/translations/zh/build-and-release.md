# 构建与发版

## 源码结构

- `apps/android/`：Android Studio/Gradle 项目。
- `services/tracker/`：Python 定位服务和本地按需地图渲染。
- `services/point-api/`：Node 点位 API、SQLite 结构和手动导入工具。
- `plugins/userscript/`：模块化用户脚本源码，构建产物写入 `dist/`。

## 计划发布的文件

1. `genshin-realtime-location-tracker-<version>-android.apk`：签名后的安装包。
2. `genshin-realtime-location-tracker-<version>.user.js`：构建后的单文件用户脚本。
3. `SHA256SUMS.txt` 和版本说明。

GitHub 自动提供源码归档。只有在支持平台上的服务器安装流程可复现后，才会考虑单独发布服务器安装包；其中只能包含代码和配置说明，不能包含本地数据或第三方地图资源。

## 签名

不要提交签名密钥或密码。Release 签名必须使用仓库之外保存的私有 keystore，或保存在 GitHub Actions Secrets 中。目前项目尚未配置 Release 密钥；在配置密钥之前，不会把生成的 Release APK 发布为可安装版本。

## Release 排除项

不要附加 Debug APK、SQLite 文件、用户标记、截图、地图瓦片、图标、GIF、FAISS/NumPy 索引、Python 虚拟环境、Node 依赖或下载的游戏资源。
