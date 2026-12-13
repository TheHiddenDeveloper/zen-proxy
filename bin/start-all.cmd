@echo off
setlocal

rem Start both zen-proxy (Claude models) and opencode-bridge (free Zen models)
rem zen-proxy: port 4040 - handles Claude Pro/Max via OAuth
rem opencode-bridge: port 4041 - routes free models through OpenCode CLI

set ZEN_PROXY_JS=%~dp0..\proxy.js
set BRIDGE_JS=%~dp0..\opencode-bridge.js

rem Find Bun
set BUN_EXE=
for /f "delims=" %%B in ('where bun.exe 2^>nul') do if /i "%%~xB"==".exe" if "%BUN_EXE%"=="" set BUN_EXE="%%B"
if "%BUN_EXE%"=="" if exist "%APPDATA%\npm\node_modules\bun\bin\bun.exe" set BUN_EXE="%APPDATA%\npm\node_modules\bun\bin\bun.exe"

echo [start-all] Starting zen-proxy (Claude models) on port 4040...
if "%BUN_EXE%"=="" (
  echo [start-all] Bun not found, using Node for zen-proxy
  start /min "zen-proxy" node "%ZEN_PROXY_JS%"
) else (
  start /min "zen-proxy" %BUN_EXE% "%ZEN_PROXY_JS%"
)

timeout /t 2 /nobreak >nul

echo [start-all] Starting opencode-bridge (free models) on port 4041...
start /min "opencode-bridge" node "%BRIDGE_JS%"

timeout /t 2 /nobreak >nul

echo [start-all] Services started:
echo   zen-proxy:        http://127.0.0.1:4040  (Claude Pro/Max models)
echo   opencode-bridge:  http://127.0.0.1:4041  (free Zen models via OpenCode)
echo.
echo Configure DSH with:
echo   - Claude models:  baseURL http://127.0.0.1:4040, api anthropic-messages
echo   - Free models:    baseURL http://127.0.0.1:4041/v1, api openai-completions
