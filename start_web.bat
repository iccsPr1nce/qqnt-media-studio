@echo off
chcp 65001 >nul
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" goto :do_setup
if not exist "sqlcipher\bin\sqlcipher.exe" goto :do_setup
goto :run_web

:do_setup
echo [QQNT Media Studio] 首次运行，正在自动安装 Python 依赖与 SQLCipher...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1"
if errorlevel 1 (
    echo.
    echo 环境安装失败，请检查上方错误信息。
    pause
    exit /b 1
)

:run_web
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0run_local.ps1" -Action Web
if errorlevel 1 (
    echo.
    echo 启动失败，请检查上方错误信息。
    pause
    exit /b 1
)
