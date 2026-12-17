@echo off
echo ========================================
echo  LM Translator - Install Script
echo ========================================
echo.

cd /d "%~dp0"

:: Set IDE command (default: code for VS Code)
set "IDE_CMD=code"
set "IDE_NAME=VS Code"

if not "%~1"=="" (
    set "IDE_CMD=%~1"
    set "IDE_NAME=%~1"
)

echo Target IDE: %IDE_NAME%
echo.

:: Find the latest VSIX file
for /f "delims=" %%i in ('dir /b /o-d *.vsix 2^>nul') do (
    set "VSIX_FILE=%%i"
    goto :found
)

echo ERROR: No VSIX file found!
echo Please run build.cmd first.
pause
exit /b 1

:found
echo Installing: %VSIX_FILE%
echo.

%IDE_CMD% --install-extension "%VSIX_FILE%" --force
if errorlevel 1 (
    echo ERROR: Installation failed!
    echo Make sure '%IDE_CMD%' is in PATH.
    pause
    exit /b 1
)

echo.
echo ========================================
echo  Extension installed successfully!
echo ========================================
echo.
echo Please reload %IDE_NAME%:
echo   Ctrl+Shift+P ^> "Reload Window"
echo.
echo Usage: install.cmd [ide_command]
echo   Examples:
echo     install.cmd              - Install to VS Code (default)
echo     install.cmd antigravity  - Install to Google Antigravity
echo     install.cmd cursor       - Install to Cursor
echo.
pause
