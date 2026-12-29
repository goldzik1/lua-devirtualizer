@echo off
rem Drag one or more protected scripts (or a folder) onto this file.
setlocal
rem The current directory is the one of the script then: a node.exe or node.cmd that lies there is not Node.js.
set "NoDefaultCurrentDirectoryInExePath=1"
node "%~dp0deob.js" %*
set "code=%errorlevel%"
rem Started from Explorer, whose command line names this file: keep the window open so that the result can be read. A script can be called
rem "a&calc&.lua": "!" reads the command line without running a part of it, and "exit" ends cmd.exe before it runs what is behind the "&".
setlocal EnableDelayedExpansion
set "line=!cmdcmdline:~0,1000!"
if /i "!line:/c=!"=="!line!" exit /b %code%
if /i "!line:%~nx0=!"=="!line!" exit /b %code%
pause
exit %code%
