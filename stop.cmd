@echo off
setlocal
cd /d "%~dp0"
node.exe key/main.mjs --stop %*
if errorlevel 1 pause
