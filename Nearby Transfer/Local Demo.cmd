@echo off
setlocal
title Nearby Transfer - Local demo
node "%~dp0server.cjs" 127.0.0.1 --open
if errorlevel 1 pause
