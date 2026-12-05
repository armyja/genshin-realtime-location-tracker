@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo  游戏截图定位服务 (用户本地索引 + 图像匹配)
echo  监听 0.0.0.0:8789 (手机填电脑局域网 IP 与此端口)
echo  同时把 /api/** 反代给本机 Point API (127.0.0.1:8787)
echo  关闭此窗口即停止服务
echo ============================================
echo.
echo  提示:想用「附近点位 / 实时标记同步」,还需要另开一个窗口跑:
echo        ..\point-api\start.cmd
echo.
python tracker_server.py 8789 0.0.0.0
pause
