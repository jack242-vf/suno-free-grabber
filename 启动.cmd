@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1

if not exist "runtime\node.exe" (
  echo [suno-free-grabber] runtime\node.exe is missing. Extract the entire ZIP first.
  popd
  pause
  exit /b 1
)

"runtime\node.exe" "app\server.mjs" --open %*
set "appExitCode=%ERRORLEVEL%"
popd
if not "%appExitCode%"=="0" (
  echo [suno-free-grabber] Startup failed. Press any key to close.
  pause
)
exit /b %appExitCode%
