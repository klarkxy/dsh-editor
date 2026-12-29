@echo off
setlocal EnableExtensions
chcp 65001 >nul
title DSH Editor Dev

set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"

cd /d "%ROOT%"
if errorlevel 1 goto :cd_failed

if not exist "%ROOT%\package.json" goto :missing_repo
if not exist "%ROOT%\scripts\dev.mjs" goto :missing_repo

:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--rebuild" set "DSH_DEV_FORCE_BUILD=1"
if /i "%~1"=="-r" set "DSH_DEV_FORCE_BUILD=1"
shift
goto :parse_args

:args_done
set "ELECTRON_RUN_AS_NODE="

where node >nul 2>nul
if not errorlevel 1 goto :check_pnpm
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
where node >nul 2>nul
if errorlevel 1 goto :missing_node

:check_pnpm
where pnpm >nul 2>nul
if not errorlevel 1 goto :check_deps
if exist "%APPDATA%\npm\pnpm.*" set "PATH=%APPDATA%\npm;%PATH%"
if exist "%LOCALAPPDATA%\pnpm\pnpm.*" set "PATH=%LOCALAPPDATA%\pnpm;%PATH%"
if defined PNPM_HOME if exist "%PNPM_HOME%\pnpm.*" set "PATH=%PNPM_HOME%;%PATH%"
if exist "%ProgramFiles%\nodejs\pnpm.*" set "PATH=%ProgramFiles%\nodejs;%PATH%"
where pnpm >nul 2>nul
if errorlevel 1 goto :missing_pnpm

:check_deps
if exist "%ROOT%\node_modules\tsdown\dist\run.mjs" if exist "%ROOT%\apps\desktop\node_modules\electron\cli.js" goto :run_dev
echo [start-dev] Dependencies not installed; running pnpm install...
call pnpm install
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" goto :failed

:run_dev
echo [start-dev] Launching DSH Editor dev from "%ROOT%"...
call pnpm run dev
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" goto :failed
endlocal & exit /b 0

:cd_failed
echo [start-dev] Failed to switch directory to "%ROOT%".
set "EXIT_CODE=1"
goto :failed

:missing_repo
echo [start-dev] Cannot find package.json or scripts\dev.mjs in "%ROOT%".
echo [start-dev] Keep start-dev.cmd in the repo root, or create a shortcut to it.
set "EXIT_CODE=1"
goto :failed

:missing_node
echo [start-dev] node was not found in PATH.
echo [start-dev] Install Node.js 26.10.0 (Windows x64) and ensure node is in PATH.
set "EXIT_CODE=1"
goto :failed

:missing_pnpm
echo [start-dev] pnpm was not found in PATH.
echo [start-dev] Install pnpm or verify Node.js / pnpm PATH settings.
set "EXIT_CODE=1"
goto :failed

:failed
echo.
echo [start-dev] Exited with code %EXIT_CODE%.
if not "%DSH_DEV_NO_PAUSE%"=="1" pause
endlocal & exit /b %EXIT_CODE%
