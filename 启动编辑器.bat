@echo off
rem 切换到当前目录并使用 ANSI/GBK 兼容输出
cd /d "%~dp0"

set "NODE_BIN="

rem 0) 内置免安装绿色版 Node.js
if exist "%~dp0runtime\node.exe" set "NODE_BIN=%~dp0runtime\node.exe"

rem 1) 本机环境变量中的 node
if not defined NODE_BIN (
    where node >nul 2>nul
    if not errorlevel 1 set "NODE_BIN=node"
)

rem 2) 常见安装目录
if not defined NODE_BIN if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_BIN if exist "%LocalAppData%\Programs\nodejs\node.exe" set "NODE_BIN=%LocalAppData%\Programs\nodejs\node.exe"

rem 3) 其他预设运行时
set "NODE_ROOT=%USERPROFILE%\.workbuddy-ai\binaries\node\versions"
if not defined NODE_BIN if exist "%NODE_ROOT%\current" set /p NODE_VER=<"%NODE_ROOT%\current"
if not defined NODE_BIN if defined NODE_VER if exist "%NODE_ROOT%\%NODE_VER%\node.exe" set "NODE_BIN=%NODE_ROOT%\%NODE_VER%\node.exe"
if not defined NODE_BIN for /d %%D in ("%NODE_ROOT%\*") do if not defined NODE_BIN if exist "%%D\node.exe" set "NODE_BIN=%%D\node.exe"

if not defined NODE_BIN goto nonode

echo Starting WeChat and Zhihu Editor...
echo.
"%NODE_BIN%" server.js --port 6688 --open
pause
exit /b 0

:nonode
echo [ERROR] Node.js runtime not found.
echo Please keep runtime\node.exe or install Node.js from https://nodejs.org/
pause
exit /b 1