@echo off
rem Locate a usable node.exe: DSH bundled runtime first, then system node.
if defined NODE if exist "%NODE%" exit /b 0
set "NODE="
if exist "D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" set "NODE=D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE if exist "C:\Program Files\nodejs\node.exe" set "NODE=C:\Program Files\nodejs\node.exe"
if not defined NODE exit /b 1
exit /b 0
