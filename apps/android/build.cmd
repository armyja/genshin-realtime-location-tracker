@echo off
chcp 65001 >nul
cd /d "%~dp0"

:: Install JDK 17, Android SDK platform 33, and Gradle 7.5.1, or set these
:: environment variables to their locations before running this script.
if not defined GRADLE_BIN set "GRADLE_BIN=gradle"
if defined JAVA_HOME set "PATH=%JAVA_HOME%\bin;%PATH%"

echo ============================================
echo  编译 原神截图定位 APK
echo ============================================
echo  JAVA_HOME  = %JAVA_HOME%
echo  SDK        = %ANDROID_HOME%
echo  Gradle     = %GRADLE_BIN%
echo ============================================
call "%GRADLE_BIN%" --no-daemon assembleDebug
echo.
echo 产物: app\build\outputs\apk\debug\app-debug.apk
pause
