@echo off
setlocal
call "%~dp0_find-node.cmd" || goto :fail
echo.
"%NODE%" "%~dp0tools\patch-desktop-asar.mjs" revert
echo.
echo Restarted DeepSeek Harness will be back to the official build.
pause
exit /b 0
:fail
echo Cannot find node.exe. Set the NODE environment variable to a node 20+ executable.
pause
exit /b 1
