@echo off
setlocal
rem zen-proxy: start the local proxy for OpenCode Zen's free models (no API key needed).
rem   zen-proxy          start it if it isn't already listening on 127.0.0.1:%PROXY_PORT%
rem   zen-proxy stop     stop it
rem Clients:
rem   OpenAI-compatible : http://127.0.0.1:4040/v1   (any placeholder API key; model big-pickle)
rem   Anthropic format  : http://127.0.0.1:4040      (model ox-alpha)  -- see claude-ox.cmd
if "%PROXY_PORT%"=="" set PROXY_PORT=4040
if "%ZEN_PROXY_JS%"=="" set ZEN_PROXY_JS=%~dp0..\proxy.js
rem Zen's free tier now only serves Bun's TLS fingerprint, so prefer Bun when it is installed.
rem Start-Process needs a real .exe: `where bun` may return the npm shim wrapper instead, so
rem look for bun.exe directly and fall back to the npm package's own copy.
set ZEN_RUNTIME=node
for /f "delims=" %%B in ('where bun.exe 2^>nul') do if /i "%%~xB"==".exe" if "%ZEN_RUNTIME%"=="node" set ZEN_RUNTIME=%%B
if "%ZEN_RUNTIME%"=="node" if exist "%APPDATA%\npm\node_modules\bun\bin\bun.exe" set ZEN_RUNTIME=%APPDATA%\npm\node_modules\bun\bin\bun.exe

if /i "%~1"=="stop" (
  powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe' or Name='bun.exe'\" | Where-Object { $_.CommandLine -like '*proxy.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; Write-Host '[zen-proxy] stopped'"
  exit /b 0
)

netstat -an | findstr /C:"127.0.0.1:%PROXY_PORT% " | findstr /C:"LISTENING" >nul
if not errorlevel 1 (
  echo [zen-proxy] already running on http://127.0.0.1:%PROXY_PORT%
  exit /b 0
)
echo [zen-proxy] starting on http://127.0.0.1:%PROXY_PORT% with %ZEN_RUNTIME% ...
if /i "%ZEN_RUNTIME%"=="node" echo [zen-proxy] note: Bun is not installed; free models need Bun ^(https://bun.sh^).
rem Start-Process detaches the proxy so this launcher can exit. Passing the paths through
rem environment variables (and adding quotes inside PowerShell) keeps spaces in the home
rem directory from breaking either cmd.exe's or PowerShell's command-line parsing.
set ZEN_WORKDIR=%~dp0..
powershell -NoProfile -Command "Start-Process -FilePath $env:ZEN_RUNTIME -ArgumentList ([char]34 + $env:ZEN_PROXY_JS + [char]34) -WorkingDirectory $env:ZEN_WORKDIR -WindowStyle Minimized"
for /l %%i in (1,1,20) do (
  netstat -an | findstr /C:"127.0.0.1:%PROXY_PORT% " | findstr /C:"LISTENING" >nul && goto ready
  ping -n 2 127.0.0.1 >nul
)
echo [zen-proxy] did not come up - check the "zen-proxy" window for errors.
exit /b 1
:ready
echo [zen-proxy] ready: OpenAI-compatible base URL http://127.0.0.1:%PROXY_PORT%/v1  (model big-pickle)

