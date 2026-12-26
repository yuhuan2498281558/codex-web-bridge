@echo off
setlocal
cd /d "%~dp0"
node.exe phone/main.mjs
if errorlevel 1 pause
