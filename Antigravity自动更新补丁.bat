@echo off
setlocal EnableExtensions
chcp 936 >nul
cd /d "%~dp0"

set "UPDATE_ARGS=%*"

echo ========================================================
echo   正在从你的 GitHub 仓库检查并自动更新 Antigravity 补丁
echo   仓库: cnsunsz/antigravity-api-patch
echo ========================================================
echo.

echo [1/5] 正在检查 GitHub 最新 Release 并同步代码...
node "%~dp0api_model_integration\scripts\self-update.mjs" %UPDATE_ARGS%
set "SYNC_CODE=%ERRORLEVEL%"
if "%SYNC_CODE%"=="10" (
    echo.
    echo ========================================================
    echo   [已是最新] 当前补丁已是 GitHub 最新版本，无需重打。
    echo   提示: 如需强制重新注入补丁，请运行:
    echo         Antigravity自动更新补丁.bat --force
    echo ========================================================
    pause
    exit /b 0
)
if not "%SYNC_CODE%"=="0" (
    echo.
    echo [失败] 拉取或编译更新未完成，未关闭 Antigravity，未改动客户端文件。
    pause
    exit /b 1
)

echo.
echo [2/5] 正在执行只读兼容性预检 ^(不关闭客户端、不改文件^)...
node "%~dp0api_model_integration\scripts\deploy.mjs" --check --patch-language-server
if errorlevel 1 (
    echo.
    echo [拦截] 新版补丁兼容性预检未通过，已中止操作；Antigravity 未被关闭。
    pause
    exit /b 1
)

echo.
echo [3/5] 预检通过！正在关闭运行中的 Antigravity 进程并检查回滚现场...
taskkill /F /IM Antigravity.exe /T >nul 2>&1
taskkill /F /IM language_server*.exe /T >nul 2>&1
timeout /t 2 /nobreak >nul

for /d %%D in ("%LOCALAPPDATA%\Programs\Antigravity\resources\.antigravity-patch-*") do (
    if exist "%%~fD\rollback-*" (
        echo.
        echo [拦截] 检测到上次异常中断保留的回滚原件目录:
        echo        %%~fD
        echo        为保护原厂恢复文件不被误删，已中止脚本执行。请先手动检查后再重试。
        pause
        exit /b 1
    )
)
if exist "%LOCALAPPDATA%\Programs\Antigravity\resources\.antigravity-model-patch\deploy.lock" (
    del /f /q "%LOCALAPPDATA%\Programs\Antigravity\resources\.antigravity-model-patch\deploy.lock" >nul 2>&1
)
for /d %%D in ("%LOCALAPPDATA%\Programs\Antigravity\resources\.antigravity-patch-*") do (
    rmdir /s /q "%%~fD" >nul 2>&1
)

echo [4/5] 正在注入最新模型补丁并同步主题守护...
node "%~dp0api_model_integration\scripts\deploy.mjs" --patch-language-server
if errorlevel 1 (
    echo.
    echo [失败] 补丁注入未完成，请检查上方报错信息。
    pause
    exit /b 1
)

node "%~dp0api_model_integration\theme-patch\install.mjs" install
if errorlevel 1 (
    echo.
    echo [警告] 主题补丁同步返回异常，但不影响核心模型补丁生效。
)

echo.
echo [5/5] 正在重新启动 Antigravity 并等待实时窗口验证...
if exist "%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe" (
    explorer.exe "%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe"
) else (
    echo [提示] 未在默认路径找到 Antigravity.exe，请手动启动。
    pause
    exit /b 0
)
timeout /t 3 /nobreak >nul
node "%~dp0api_model_integration\theme-patch\install.mjs" verify --wait
if errorlevel 1 (
    echo [警告] 主题实时校验超时，请确认 Antigravity 窗口已正常打开。
    pause
    exit /b 0
)

echo ========================================================
echo   [完成] Antigravity 补丁已自动更新并重启生效！
echo ========================================================
timeout /t 3
exit /b 0