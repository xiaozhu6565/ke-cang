@echo off
chcp 65001 >nul
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22+ is required. Install it from https://nodejs.org
  pause
  exit /b 1
)
echo Clearing local cache. Downloads are kept by default.
echo WARNING: --all permanently removes the default downloads directory.
echo.
node "%~dp0bin\ke-cang.mjs" clear %*
set "KE_CANG_CLEAR_EXIT=%errorlevel%"
echo.
pause
exit /b %KE_CANG_CLEAR_EXIT%
