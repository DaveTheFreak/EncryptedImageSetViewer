@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on PATH.
  echo Install Node.js LTS from https://nodejs.org/ and run this file again.
  pause
  exit /b 1
)

if not exist node_modules (
  echo Installing dependencies ^(first run only^)...
  call npm install
  if errorlevel 1 (
    echo npm install failed.
    pause
    exit /b 1
  )
)

echo Building app...
call npm run build
if errorlevel 1 (
  echo Build failed.
  pause
  exit /b 1
)

REM free port 4173 if a previous server instance is still running
for /f "tokens=5" %%p in ('netstat -ano ^| findstr :4173 ^| findstr LISTENING') do taskkill /PID %%p /F >nul 2>nul

REM start the preview server hidden (no console window stays open),
REM give it a moment to boot, then open the default browser
powershell -NoProfile -Command "Start-Process -WindowStyle Hidden -FilePath cmd.exe -ArgumentList '/c npx vite preview --port 4173 --strictPort' -WorkingDirectory '%~dp0'"
ping -n 4 127.0.0.1 >nul
REM dev entry point: ?dev=1 switches on live console logging AND the dev-only
REM debug handles (window.__pool / __perflog) in the app
start "" "http://localhost:4173/?dev=1"

REM close this console window; the server keeps running in the background.
REM It is cleaned up automatically on the next run (port-freeing above).
exit
