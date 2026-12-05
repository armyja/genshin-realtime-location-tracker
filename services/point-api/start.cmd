@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo  原神实时位置追踪助手 · 本地 SQLite 服务
echo  监听 http://127.0.0.1:8787 (仅本机)
echo  关闭此窗口即停止服务
echo ============================================
node server.mjs
pause
