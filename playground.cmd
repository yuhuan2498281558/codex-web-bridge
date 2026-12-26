@echo off
setlocal
cd /d "%~dp0"
if not exist "%~dp0..\codex-web-playground\" (
  echo The sample folder codex-web-playground is missing.
  pause
  exit /b 1
)
echo Personal mode uses the local Codex account. Sending messages may incur charges.
echo Workspace: codex-web-playground only
echo Open http://127.0.0.1:18733/ after startup.
echo Pairing file: "%LOCALAPPDATA%\CodexWebBridge\pair-18733.txt"
node.exe local.mjs --workspace "%~dp0..\codex-web-playground" --write --port 18733
if errorlevel 1 pause
