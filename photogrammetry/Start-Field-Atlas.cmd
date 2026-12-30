@echo off
setlocal
cd /d "%~dp0"
docker info >nul 2>&1
if errorlevel 1 (
  echo Start Docker Desktop with Linux containers, then reopen this launcher.
  pause
  exit /b 1
)
docker image inspect field-atlas:1 >nul 2>&1
if errorlevel 1 (
  echo Building Field Atlas for first use. Internet access is required.
  docker compose up --build -d --wait
) else (
  docker compose up --no-build --pull never -d --wait
)
if errorlevel 1 (
  echo Could not start Field Atlas. See README.md for troubleshooting.
  pause
  exit /b 1
)
start "" http://127.0.0.1:8732
