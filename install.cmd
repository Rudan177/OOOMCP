@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    echo 没有找到 Node.js。
    echo 请先安装 Node 18 或更高版本：https://nodejs.org
    echo.
    pause
    exit /b 1
)

node install.js %*
set CODE=%ERRORLEVEL%
echo.
if not "%CODE%"=="0" pause
exit /b %CODE%
