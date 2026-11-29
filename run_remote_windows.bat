@echo off
chcp 65001 >nul
REM 아이폰 등 외부 기기에서 접속하기 위한 실행 스크립트 (Windows VPS 용)
cd /d %~dp0
if not exist .venv (
  python -m venv .venv
)
call .venv\Scripts\activate.bat
pip install -q -r requirements.txt
if not exist data mkdir data
if not exist data\app_token.txt (
  python -c "import secrets;print(secrets.token_urlsafe(24))" > data\app_token.txt
)
set /p APP_TOKEN=<data\app_token.txt
set HOST=0.0.0.0
set PORT=8000
echo.
echo ==========================================================
echo  아이폰에서 접속:  http://[이 PC의 Tailscale IP]:8000
echo  앱 토큰 (웹 화면 '앱 토큰' 칸에 입력):
echo     %APP_TOKEN%
echo ==========================================================
echo.
python -m app
pause
