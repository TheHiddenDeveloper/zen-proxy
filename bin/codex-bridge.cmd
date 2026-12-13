@echo off
setlocal
rem codex-bridge: start/stop the Responses API adapter Codex needs, backed by
rem zen-proxy, on 127.0.0.1:%CODEX_BRIDGE_PORT%.
rem   codex-bridge        start it if it isn't already listening
rem   codex-bridge stop   stop it
if "%CODEX_BRIDGE_PORT%"=="" set CODEX_BRIDGE_PORT=4042
if "%CODEX_BRIDGE_JS%"=="" set CODEX_BRIDGE_JS=%~dp0..\codex-bridge.js

if /i "%~1"=="stop" (
  powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*codex-bridge.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; Write-Host '[codex-bridge] stopped'"
  exit /b 0
)

netstat -an | findstr /C:"127.0.0.1:%CODEX_BRIDGE_PORT% " | findstr /C:"LISTENING" >nul
if not errorlevel 1 (
  echo [codex-bridge] already running on http://127.0.0.1:%CODEX_BRIDGE_PORT%
  exit /b 0
)
echo [codex-bridge] starting on http://127.0.0.1:%CODEX_BRIDGE_PORT% ...
set CODEX_BRIDGE_WORKDIR=%~dp0..
powershell -NoProfile -Command "Start-Process -FilePath node -ArgumentList ([char]34 + $env:CODEX_BRIDGE_JS + [char]34) -WorkingDirectory $env:CODEX_BRIDGE_WORKDIR -WindowStyle Minimized"
for /l %%i in (1,1,20) do (
  netstat -an | findstr /C:"127.0.0.1:%CODEX_BRIDGE_PORT% " | findstr /C:"LISTENING" >nul && goto ready
  ping -n 2 127.0.0.1 >nul
)
echo [codex-bridge] did not come up.
exit /b 1
:ready
echo [codex-bridge] ready: http://127.0.0.1:%CODEX_BRIDGE_PORT%/v1  (Responses API for Codex)
