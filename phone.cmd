@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
node.exe phone/main.mjs --open
if errorlevel 1 pause
