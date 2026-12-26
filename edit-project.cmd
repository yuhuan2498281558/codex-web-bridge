@echo off
setlocal
set "CWB_PICKED_FOLDER=%~f1"
cd /d "%~dp0"
echo Personal mode with write access to ONE selected project.
echo Open http://127.0.0.1:18735/ after startup.
echo Pairing file: "%LOCALAPPDATA%\CodexWebBridge\pair-18735.txt"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -Command "$ErrorActionPreference='Stop'; $folder=$env:CWB_PICKED_FOLDER; if (!$folder) { Add-Type -AssemblyName System.Windows.Forms; $picker=New-Object System.Windows.Forms.FolderBrowserDialog; $picker.Description='Select ONE project folder to allow Codex to edit'; $picker.ShowNewFolderButton=$false; try { if ($picker.ShowDialog() -ne 'OK') { exit 0 }; $folder=$picker.SelectedPath } finally { $picker.Dispose() } }; if (!(Test-Path -LiteralPath $folder -PathType Container)) { throw 'Select a project folder.' }; node.exe local.mjs --workspace $folder --write --port 18735; exit $LASTEXITCODE"
if errorlevel 1 pause
