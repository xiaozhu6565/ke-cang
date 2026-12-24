@echo off
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22+ is required. Install it from https://nodejs.org
  pause
  exit /b 1
)
node "%~dp0bin\harvest-ui.mjs"
if errorlevel 1 pause
