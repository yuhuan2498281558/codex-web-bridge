@echo off
setlocal
cd /d "%~dp0"
node.exe local.mjs --stop --port 18731
if errorlevel 1 pause
