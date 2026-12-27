@echo off
rem Drag one or more protected scripts (or a folder) onto this file.
node "%~dp0deob.js" %*
rem Started from Explorer: keep the window open so that the result can be read.
echo %cmdcmdline% | "%SystemRoot%\System32\find.exe" /i "/c" >nul && pause
