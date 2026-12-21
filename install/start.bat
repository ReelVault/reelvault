@echo off
rem ReelVault launcher (Windows) — part of the release archive.
rem Keeps all state inside the archive folder by default:
rem   .\data  (database, secrets, images, logs)   .\web  (web UI)
setlocal

set "HERE=%~dp0"
if "%HERE:~-1%"=="\" set "HERE=%HERE:~0,-1%"

rem Optional overrides written by the installer (APP_HOST, APP_PORT, …):
if exist "%HERE%\settings.cmd" call "%HERE%\settings.cmd"

rem A static ffmpeg/ffprobe pair dropped into .\bin (installer fallback) wins.
if exist "%HERE%\bin" set "PATH=%HERE%\bin;%PATH%"

rem Point the server at the bundled pair unless already overridden (the admin UI still wins).
if not defined APP_FFMPEG_PATH if exist "%HERE%\bin\ffmpeg.exe" set "APP_FFMPEG_PATH=%HERE%\bin\ffmpeg.exe"
if not defined APP_FFPROBE_PATH if exist "%HERE%\bin\ffprobe.exe" set "APP_FFPROBE_PATH=%HERE%\bin\ffprobe.exe"

if not defined ROOT_DIR set "ROOT_DIR=%HERE%\data"
rem The server resolves its installation from this root; a compiled executable
rem cannot derive it from its own module path (Bun's virtual filesystem).
if not defined REELVAULT_INSTALL_ROOT set "REELVAULT_INSTALL_ROOT=%HERE%"
if not defined APP_WEB_DIST set "APP_WEB_DIST=%HERE%\web"
if not defined APP_HOST set "APP_HOST=127.0.0.1"
if not defined APP_PORT set "APP_PORT=3030"

if not exist "%ROOT_DIR%" mkdir "%ROOT_DIR%"

rem One explicit env file, anchored at this launcher folder (see start.sh):
rem without it the server and the admin commands below would each load the
rem .env of a different working directory.
if exist "%HERE%\.env" (
  set "ENV_FILE_ARGS=--env-file="%HERE%\.env""
) else (
  set "ENV_FILE_ARGS=--no-env-file"
)

rem `start.bat <command> [args]` runs an administration command instead of the
rem server: doctor, admin:reset-password <email>, db:backup, ... (package.json).
if "%~1"=="" goto server
set "PATH=%HERE%\bun;%PATH%"
cd /d "%HERE%\server"
"%HERE%\bun\bun.exe" %ENV_FILE_ARGS% run %*
exit /b %ERRORLEVEL%

:server

rem Optional Bun runtime flags — set APP_BUN_FLAGS=--smol in settings.cmd on
rem small-RAM Windows hosts to shrink the JavaScript heap.
"%HERE%\bun\bun.exe" %APP_BUN_FLAGS% %ENV_FILE_ARGS% run "%HERE%\server\src\index.ts"
set "REELVAULT_EXIT=%ERRORLEVEL%"
if not "%REELVAULT_EXIT%"=="0" (
  echo.
  echo ReelVault exited with code %REELVAULT_EXIT%. Check the logs under "%ROOT_DIR%\logs".
  pause
)
exit /b %REELVAULT_EXIT%
