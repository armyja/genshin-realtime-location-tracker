# 本地截图定位服务

定位服务将裁剪后的游戏截图与本地构建的图像索引匹配，换算成地图坐标，并通过本地点位 API 提供附近点位查询。

## 依赖与本地数据

需要 Python 3.9 或更新版本、OpenCV contrib、NumPy、FAISS CPU 和 Pillow。FAISS 可能需要按平台选择安装方式。仓库不包含 Python 环境、地图瓦片、特征数组或 FAISS 索引。

默认定位服务使用被 Git 忽略的 `_mhycache/` 目录中的自建索引。要获取地图参考数据并建立索引，请在此目录中主动运行：

```sh
python3 mhycache.py all
```

这条命令会访问配置的数据来源服务。运行前请阅读[数据政策]({{< relref "docs/data-policy" >}})并确认适用规则。请求串行执行，间隔至少 500 毫秒；收到 HTTP 403 或 429 时会停止。瓦片已下载后，可用 `python3 mhycache.py build` 在本地重新建立索引。

## 启动

先在另一个终端启动点位 API，再启动定位服务：

```sh
python3 tracker_server.py 8789 0.0.0.0
```

手机通过 `8789` 端口连接定位服务；定位服务会把 `/api/` 请求转发到 `127.0.0.1:8787` 的点位 API。`YSWB_TRACKER_PORT` 可覆盖定位端口，`YSMAP_BASE` 可更改点位 API 地址。

特征索引和下载的瓦片保留在用户设备上，由 Git 忽略，也不包含在 Release 中。
