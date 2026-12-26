@echo off
setlocal
cd /d "%~dp0"
echo Local Codex projects and conversations - read-only files
echo Open http://127.0.0.1:18731/ after startup.
echo Pairing file: "%LOCALAPPDATA%\CodexWebBridge\pair-18731.txt"
node.exe local.mjs --all --workspace "%~dp0.." --port 18731
if errorlevel 1 pause
