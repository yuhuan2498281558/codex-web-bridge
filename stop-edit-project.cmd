@echo off
setlocal
cd /d "%~dp0"
node.exe local.mjs --stop --port 18735
if errorlevel 1 pause
