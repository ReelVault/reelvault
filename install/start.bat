@echo off
rem ReelVault launcher (Windows) — part of the release archive.
rem Keeps all state inside the archive folder by default:
rem   .\data  (database, secrets, images, logs)   .\web  (web UI)
setlocal

set "HERE=%~dp0"
if "%HERE:~-1%"=="\" set "HERE=%HERE:~0,-1%"

rem Recover an interrupted post-exit update swap before anything launches:
rem apply-update.cmd moves the trees one name at a time and removes
rem .update-pending only after every move succeeded, so a power loss can leave
rem a name missing from the live folder. The remaining pending trees are then
rem moved in, and a name still missing afterwards comes back from .previous
rem (the rollback point).
call :recover_interrupted_swap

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

:recover_interrupted_swap
rem Only a half-moved swap needs repairing: .update-pending alone may belong
rem to an extraction that never finished, and moving that in would break the
rem install. A live name that the release always carries and that is missing
rem proves the swap script ran (it starts only after a complete extraction).
if not exist "%HERE%\.update-pending" goto recover_missing_live
set "RECOVER_NEEDED=0"
for %%n in (server bun) do if not exist "%HERE%\%%n" set "RECOVER_NEEDED=1"
if "%RECOVER_NEEDED%"=="0" goto recover_missing_live
echo Recovering an interrupted update swap...
if not exist "%HERE%\.previous" mkdir "%HERE%\.previous"
if not exist "%HERE%\.update-discard" mkdir "%HERE%\.update-discard"
for %%n in (server bun bin start.sh) do call :recover_swap_name "%%n"
rem start.bat is the launcher running right now: the recovery never moves it.
rem Its pending copy is spent with the rest of the pending tree.
if exist "%HERE%\.update-pending" rmdir /s /q "%HERE%\.update-pending"
:recover_missing_live
for %%n in (server bun bin start.sh) do call :recover_live_name "%%n"
goto :eof

:recover_swap_name
set "RECOVER_NAME=%~1"
set "RECOVER_PENDING=%HERE%\.update-pending\ReelVault\%RECOVER_NAME%"
if not exist "%RECOVER_PENDING%" goto :eof
set "RECOVER_PREVIOUS=%HERE%\.previous\%RECOVER_NAME%"
set "RECOVER_LIVE=%HERE%\%RECOVER_NAME%"
if not exist "%RECOVER_LIVE%" goto recover_swap_in
if exist "%RECOVER_PREVIOUS%" (
  rem A superseded rollback point must not block the move: set it aside.
  move "%RECOVER_PREVIOUS%" "%HERE%\.update-discard\%RECOVER_NAME%-recovery-%RANDOM%" >NUL 2>&1
  if exist "%RECOVER_PREVIOUS%" goto :eof
)
move "%RECOVER_LIVE%" "%RECOVER_PREVIOUS%" >NUL 2>&1
if exist "%RECOVER_LIVE%" goto :eof
:recover_swap_in
move "%RECOVER_PENDING%" "%RECOVER_LIVE%" >NUL 2>&1
if exist "%RECOVER_LIVE%" goto :eof
rem The release could not be moved in: put the replaced tree back.
if exist "%RECOVER_PREVIOUS%" if not exist "%RECOVER_LIVE%" move "%RECOVER_PREVIOUS%" "%RECOVER_LIVE%" >NUL 2>&1
goto :eof

:recover_live_name
set "RECOVER_NAME=%~1"
if exist "%HERE%\%RECOVER_NAME%" goto :eof
if not exist "%HERE%\.previous\%RECOVER_NAME%" goto :eof
move "%HERE%\.previous\%RECOVER_NAME%" "%HERE%\%RECOVER_NAME%" >NUL 2>&1
if not exist "%HERE%\%RECOVER_NAME%" goto :eof
echo Recovered %RECOVER_NAME% from the previous version.
goto :eof
