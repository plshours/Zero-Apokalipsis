@echo off
rem ============================================================================
rem dev-start.bat — запуск лаунчера из исходников (без сборки exe)
rem Двойной клик. Требует node_modules с electron в этой папке.
rem ============================================================================
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo Нет node_modules\electron — сначала: npm i
  pause
  exit /b 1
)
start "" "node_modules\electron\dist\electron.exe" .
