@echo off
chcp 65001 >nul
REM Windows 로그인 시 자동매매 서버 자동 실행 (VPS 재부팅 대비)
set STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup
echo @echo off> "%STARTUP%\ai_trader.bat"
echo start "AI Trader" /min cmd /c "%~dp0run_remote_windows.bat">> "%STARTUP%\ai_trader.bat"
echo 자동 실행 등록 완료: %STARTUP%\ai_trader.bat
pause
