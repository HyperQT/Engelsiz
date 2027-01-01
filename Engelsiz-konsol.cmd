@echo off
chcp 65001 >nul
title Engelsiz (konsol)
cd /d "%~dp0"
node engelsiz.js
echo.
echo Engelsiz durdu. Pencereyi kapatmak icin bir tusa bas.
pause >nul
