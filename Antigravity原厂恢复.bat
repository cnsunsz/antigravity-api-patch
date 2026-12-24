@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"

set "WITH_THEME=0"
for %%A in (%*) do (
    if /I "%%~A"=="--with-theme" set "WITH_THEME=1"
)

set "RES_DIR=%LOCALAPPDATA%\Programs\Antigravity\resources"
if not exist "%RES_DIR%\app.asar" (
    echo [失败] 未找到 Antigravity 安装目录:
    echo        %RES_DIR%
    pause
    exit /b 1
)

echo ========================================================
echo   正在将 Antigravity 恢复为官方原厂文件（升级前准备）
echo   目标目录: %RES_DIR%
echo ========================================================
echo.

echo [1/4] 正在关闭运行中的 Antigravity 与 language_server 进程...
taskkill /F /IM Antigravity.exe /T >nul 2>&1
taskkill /F /IM language_server*.exe /T >nul 2>&1
timeout /t 2 /nobreak >nul

echo [2/4] 正在检查未完成的回滚现场并清理残留锁 ^(deploy.lock^)...
for /d %%D in ("%RES_DIR%\.antigravity-patch-*") do (
    if exist "%%~fD\rollback-*" (
        echo.
        echo [拦截] 检测到上次异常中断保留的回滚原件目录:
        echo        %%~fD
        echo        为保护原厂恢复文件不被误删，已中止执行。请先手动检查后再重试。
        pause
        exit /b 1
    )
)
if exist "%RES_DIR%\.antigravity-model-patch\deploy.lock" (
    del /f /q "%RES_DIR%\.antigravity-model-patch\deploy.lock" >nul 2>&1
)
for /d %%D in ("%RES_DIR%\.antigravity-patch-*") do (
    rmdir /s /q "%%~fD" >nul 2>&1
)

echo [3/4] 正在校验并还原官方原厂 app.asar 与 language_server.exe...
node "%~dp0api_model_integration\scripts\update-preflight.mjs" prepare --resources "%RES_DIR%"
if errorlevel 1 (
    echo.
    echo [失败] 原厂恢复未完成，请检查上方报错信息。
    echo        提示：如仍有后台进程占用文件，请关闭所有 Antigravity 窗口后重试。
    pause
    exit /b 1
)

if "%WITH_THEME%"=="1" (
    echo.
    echo [4/4] 检测到 --with-theme 参数，正在同步卸载主题守护进程...
    node "%~dp0api_model_integration\theme-patch\install.mjs" uninstall
    if errorlevel 1 (
        echo [警告] 主题守护进程卸载返回异常，但不影响官方客户端升级。
    )
) else (
    echo [4/4] 已保留 ~/.gemini/antigravity 下的模型配置、.env 与主题用户配置。
)

echo.
echo ========================================================
echo   [完成] Antigravity 已恢复为官方原厂状态！
echo   下一步：
echo     1. 启动 Antigravity 或运行官方安装包完成版本更新；
echo     2. 更新完成后，双击运行「Antigravity补丁重打.bat」重新打补丁。
echo   （如需连同主题守护一起卸载，可带参数运行: Antigravity原厂恢复.bat --with-theme）
echo ========================================================
pause
exit /b 0
