@echo off
setlocal
set "project=%~dp0"

if /i "%project:~0,16%"=="\\wsl.localhost\" goto start_wsl
if /i "%project:~0,7%"=="\\wsl$\" goto start_wsl

if exist "%project%.venv\Scripts\python.exe" goto start_native
if exist "%project%.venv\bin\activate" goto start_wsl_from_drive
echo Set up .venv as described in README.md.
goto failed

:start_native
pushd "%project%"
if errorlevel 1 goto failed
.venv\Scripts\python.exe -m app.launcher %*
set "status=%ERRORLEVEL%"
popd
if not "%status%"=="0" goto failed
exit /b 0

:start_wsl
for /f "tokens=1,2,* delims=\" %%A in ("%project%") do (
    set "distro=%%B"
    set "linux_path=%%C"
)
set "linux_path=/%linux_path:\=/%"
for /f "delims=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_." %%A in ("%distro%") do (
    echo Use the Ubuntu launcher for this WSL distribution name.
    goto failed
)
wsl.exe --distribution %distro% --cd "%linux_path%" --exec bash ./start-backtesting.sh %*
if errorlevel 1 goto failed
exit /b 0

:start_wsl_from_drive
wsl.exe --cd "%project:~0,-1%" --exec bash ./start-backtesting.sh %*
if errorlevel 1 goto failed
exit /b 0

:failed
pause
exit /b 1
