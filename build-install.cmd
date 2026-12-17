@echo off
echo ========================================
echo  LM Translator - Build ^& Install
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

echo [1/4] Compiling TypeScript...
call npm run compile
if errorlevel 1 (
    echo ERROR: Compile failed!
    pause
    exit /b 1
)

echo.
echo [2/4] Packaging extension...
call vsce package --allow-missing-repository
if errorlevel 1 (
    echo ERROR: Package failed!
    pause
    exit /b 1
)

echo.
echo [3/4] Installing extension...
for /f "delims=" %%i in ('dir /b /o-d *.vsix 2^>nul') do (
    set "VSIX_FILE=%%i"
    goto :install
)

echo ERROR: No VSIX file found!
pause
exit /b 1

:install
echo Installing: %VSIX_FILE%
%IDE_CMD% --install-extension "%VSIX_FILE%" --force
if errorlevel 1 (
    echo ERROR: Installation failed!
    echo Make sure '%IDE_CMD%' is in PATH.
    pause
    exit /b 1
)

echo.
echo [4/4] Done!
echo ========================================
echo  Build ^& Install completed!
echo ========================================
echo.
echo Please reload %IDE_NAME%:
echo   Ctrl+Shift+P ^> "Reload Window"
echo.
echo Usage: build-install.cmd [ide_command]
echo   Examples:
echo     build-install.cmd              - Build and install to VS Code (default)
echo     build-install.cmd antigravity  - Build and install to Google Antigravity
echo     build-install.cmd cursor       - Build and install to Cursor
echo.
pause
