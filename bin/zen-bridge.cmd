@echo off
setlocal
rem zen-bridge: start/stop the OpenCode CLI bridge that serves free Zen models to
rem tool-heavy clients (DeepSeek Harness) on 127.0.0.1:%BRIDGE_PORT%.
rem   zen-bridge        start it if it isn't already listening
rem   zen-bridge stop   stop it
if "%BRIDGE_PORT%"=="" set BRIDGE_PORT=4041
if "%BRIDGE_JS%"=="" set BRIDGE_JS=%~dp0..\opencode-bridge.js

if /i "%~1"=="stop" (
  powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*opencode-bridge.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; Write-Host '[zen-bridge] stopped'"
  exit /b 0
)

netstat -an | findstr /C:"127.0.0.1:%BRIDGE_PORT% " | findstr /C:"LISTENING" >nul
if not errorlevel 1 (
  echo [zen-bridge] already running on http://127.0.0.1:%BRIDGE_PORT%
  exit /b 0
)
echo [zen-bridge] starting on http://127.0.0.1:%BRIDGE_PORT% ...
set BRIDGE_WORKDIR=%~dp0..
powershell -NoProfile -Command "Start-Process -FilePath node -ArgumentList ([char]34 + $env:BRIDGE_JS + [char]34) -WorkingDirectory $env:BRIDGE_WORKDIR -WindowStyle Minimized"
for /l %%i in (1,1,20) do (
  netstat -an | findstr /C:"127.0.0.1:%BRIDGE_PORT% " | findstr /C:"LISTENING" >nul && goto ready
  ping -n 2 127.0.0.1 >nul
)
echo [zen-bridge] did not come up.
exit /b 1
:ready
echo [zen-bridge] ready: http://127.0.0.1:%BRIDGE_PORT%/v1
