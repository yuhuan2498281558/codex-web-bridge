@echo off
setlocal
cd /d "%~dp0"
where.exe node.exe >nul 2>&1 || (echo Please install Node.js 22.14 or newer. & pause & exit /b 1)
if not exist "public\markdown-it.min.js" (
  call npm.cmd ci --omit=dev --no-fund --no-audit
  if errorlevel 1 (pause & exit /b 1)
)
node.exe key/main.mjs %*
if errorlevel 1 pause
