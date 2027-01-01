@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem Engelsiz.exe'yi Windows'un kendi C# derleyicisiyle yapar (indirme yok).
"%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 /win32icon:arayuz\engelsiz.ico /out:Engelsiz.exe /r:System.Web.Extensions.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.ServiceProcess.dll /r:System.Core.dll arayuz\*.cs
if errorlevel 1 (echo. & echo Derleme basarisiz. & pause & exit /b 1)
echo Engelsiz.exe hazir.
