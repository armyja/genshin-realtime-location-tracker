# 安卓悬浮窗

此模块包含 Android 截屏和悬浮窗应用。它会把裁剪后的屏幕图像发送给本地定位服务，并显示识别位置、附近点位和已选目标的方位。

## 构建

需要 JDK 17、Android SDK Platform 33、Build Tools 33.0.2 和 Gradle 7.5.1。

```sh
gradle --no-daemon assembleDebug
```

Debug APK 输出到 `app/build/outputs/apk/debug/`。服务器地址填写电脑的局域网 IP 和定位端口，例如 `http://<电脑局域网 IP>:8789`。

Release 不使用公开的 Debug 密钥签名。详见[构建与发版说明]({{< relref "docs/build-and-release" >}})。

应用需要 Android 屏幕捕获和悬浮窗权限；它不会读取游戏进程内存，也不会修改游戏客户端。

Android application ID 保留为 `com.yswb.locate`，以便更新时沿用现有安装身份和本地应用数据；公开仓库和 Gradle 项目使用新的描述性名称。
