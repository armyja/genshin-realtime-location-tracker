# 本地点位 API

此服务将点位元数据和用户标记保存在本地 SQLite 数据库中，供安卓悬浮窗、定位服务和地图用户脚本查询附近点位。仓库不提供预填充数据库。

## 环境与启动

需要 Node.js 22.5 或更新版本，以使用内置的 `node:sqlite` 模块。在此目录运行：

```sh
node server.mjs
```

默认只监听 `127.0.0.1:8787`，并在启动时创建 `data/ysmap.db`。可通过 `YSMAP_PORT` 和 `YSMAP_DB` 覆盖默认值。数据库目录由 Git 忽略。

定位服务会将 `/api/` 请求转发给此回环地址服务。手机通常连接 `8789` 端口的定位服务，不会直接连接此 API。

## 数据获取

点位导入由用户主动发起。命令行提供明确的导入和维护命令：

```sh
node crawl.mjs stats
node crawl.mjs mhy
node crawl.mjs v3
node crawl.mjs all
```

请求串行执行，最小间隔为 500 毫秒。数据来源返回拒绝或限流响应（HTTP 401、403、429，或识别到的来源拒绝码）时，当前任务立即停止，不会通过其他路径重试。可用 `YSWB_REQUEST_INTERVAL_MS` 增大间隔，不能将间隔降到最低值以下。不提供代理轮换或后台定时抓取。

附近点位查询默认不会自动获取点位描述。描述队列默认关闭。若要在当前本地服务中明确开启，可发送：

```sh
curl -X POST http://127.0.0.1:8787/api/desc/auto \
  -H 'content-type: application/json' \
  -d '{"on":true}'
```

队列开启后，只会将后续附近查询中缺失的描述加入队列。发送 `{"on":false}` 可关闭；如果数据来源拒绝或限流，队列也会停止并清空。

部分可选的官方地图导入可以通过 `MHY_COOKIE` 环境变量使用 Cookie。不要将 Cookie 放在命令行参数、Shell 历史、日志、截图或 Git 中，也不要提交凭据。

## 常用接口

| 接口 | 用途 |
|---|---|
| `GET /api/health` | 服务和数据库状态 |
| `GET /api/stats` | 本地数据库记录数量 |
| `GET /api/nearby` | 查询附近点位和标记状态 |
| `GET /api/points/mhy` | 搜索本地保存的官方地图点位 |
| `GET /api/points/v3` | 搜索本地保存的 V3 点位 |
| `GET /api/marks` | 读取本地用户标记 |
| `GET /api/desc/auto` | 查看描述队列状态 |
| `POST /api/desc/auto` | 明确开启、关闭或重置队列 |

服务只绑定回环地址。不要将此 API 直接暴露给不可信网络。接口路由详见 `server.mjs`。

## 本地数据与许可证

SQLite 数据库、导入点位、用户标记和备份都属于本地用户数据，不包含在仓库或 Release 中。项目许可证只适用于项目自有代码，不涵盖第三方数据集、游戏素材或地图服务。详见[数据政策]({{< relref "docs/data-policy" >}})。
