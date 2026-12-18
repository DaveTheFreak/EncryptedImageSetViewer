@echo off
setlocal
set "APPDIR=%~dp0"

REM --- free port 4173 from a previous run: ask the old server to shut down ---
REM --- (graceful /__shutdown beacon first; if a listener is STILL on 4173   ---
REM --- afterwards, it is not our server (e.g. a stale vite preview) and gets ---
REM --- killed — otherwise server.ps1 cannot bind and the browser silently   ---
REM --- keeps showing whatever the stale process serves). Listener detection  ---
REM --- uses Get-NetTCPConnection because a raw TCP connect to 'localhost'   ---
REM --- can miss IPv4/IPv6-bound listeners.                                   ---
powershell -NoProfile -Command "$p = Get-NetTCPConnection -LocalPort 4173 -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique; if ($p) { try { Invoke-WebRequest -UseBasicParsing -Uri 'http://localhost:4173/__shutdown' -TimeoutSec 2 | Out-Null } catch {}; Start-Sleep -Seconds 4 }; $p = Get-NetTCPConnection -LocalPort 4173 -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique; foreach ($x in $p) { try { Stop-Process -Id $x -Force -ErrorAction SilentlyContinue } catch {} }; if ($p) { Start-Sleep -Seconds 1 }"

REM --- start the server hidden (no console window stays open) ---
powershell -NoProfile -Command "Start-Process -WindowStyle Hidden -FilePath powershell.exe -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File \"%APPDIR%server.ps1\"'"

REM --- give the server a moment, then open the app in the default browser ---
REM --- shipping entry point: plain URL, NO ?dev=1 — so the app gets no     ---
REM --- console logging and no window.__pool/__perflog debug handles        ---
timeout /t 2 /nobreak >nul
start "" "http://localhost:4173/"

REM --- close this console window; the server keeps running in the background ---
exit
