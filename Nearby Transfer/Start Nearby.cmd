@echo off
setlocal
title Nearby Transfer - Wi-Fi
node "%~dp0server.cjs" --open
if errorlevel 1 pause
