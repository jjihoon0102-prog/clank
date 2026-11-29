# 📱 아이폰 하나로 운영하기

MT5 자동매매는 **MT5 프로그램이 24시간 켜져 있는 Windows 컴퓨터**가 필요합니다.
아이폰에서는 MT5 프로그램을 자동으로 조종할 수 없기 때문에, 아래 구조로 운영합니다.

```
[아이폰]  ──(Tailscale 암호화 연결)──▶  [클라우드 Windows 서버(VPS)]
 Safari / 홈화면 앱                       MT5 터미널 + 이 자동매매 앱 (24시간)
 = 리모컨·모니터                           = 실제 매매 실행
```

아이폰이 꺼져 있거나 인터넷이 끊겨도 서버에서 매매와 SL 관리는 계속됩니다.
모든 설정은 아이폰만으로 할 수 있습니다.

---

## 1단계. Windows VPS 빌리기 (약 10~30분)
- "Windows VPS" 를 제공하는 아무 업체나 가능합니다. 권장 사양: **Windows Server 2019/2022, 2 vCPU, 4GB RAM**
- 지역은 IC Markets 서버와 가까운 **미국 뉴욕(NY)** 또는 **런던**이 체결 속도에 유리합니다.
- IC Markets 가 일정 거래량 이상의 고객에게 VPS 혜택을 주는 경우가 있으니, IC Markets 고객센터에 먼저 확인해 보세요.
- 결제 후 받는 **IP 주소 / 사용자 이름(Administrator) / 비밀번호**를 메모하세요.

## 2단계. 아이폰에서 VPS 원격 접속
1. App Store 에서 Microsoft **"Windows App"** (구 Remote Desktop) 설치
2. `+` → **PC 추가** → PC 이름에 VPS IP 입력 → 사용자 계정에 Administrator / 비밀번호
3. 접속하면 아이폰 화면에 Windows 바탕화면이 보입니다. (두 손가락으로 확대/스크롤)

> 이 단계는 **처음 설치할 때만** 필요합니다. 이후 매일의 확인/조작은 5단계의 웹앱으로 합니다.

## 3단계. VPS 안에서 설치 (원격 화면에서 진행)
1. **MT5**: VPS 의 브라우저(Edge)로 IC Markets 홈페이지 → MetaTrader 5 다운로드·설치
   → 계좌로 로그인 → 상단 **[Algo Trading]** 버튼을 초록색으로 켭니다.
2. **Python**: python.org → Downloads → Windows → Python 3.12 설치.
   설치 첫 화면에서 **"Add python.exe to PATH" 체크** 필수.
3. **이 앱**: GitHub 저장소 → 브랜치 `claude/mt5-auto-trading-webapp-7xwo4i` → **Code → Download ZIP**
   → 바탕화면에 압축 해제.

## 4단계. Tailscale 로 안전하게 연결 (포트 개방 불필요)
1. VPS: tailscale.com 에서 Windows 용 설치 → 로그인
2. 아이폰: App Store 에서 **Tailscale** 설치 → **같은 계정**으로 로그인 → 연결(ON)
3. 아이폰 Tailscale 앱에서 VPS 의 IP(`100.x.x.x`)를 확인해 메모

> Tailscale 을 쓰면 인터넷에 서버를 공개하지 않고, 내 아이폰에서만 암호화된 경로로 접속됩니다.
> 계좌 비밀번호를 입력하는 화면이므로 포트를 직접 여는 방식보다 훨씬 안전합니다.

## 5단계. 앱 실행
1. 압축 푼 폴더에서 **`install_autostart.bat`** 더블클릭 (한 번만) → 재부팅 후 자동 실행 등록
2. **`run_remote_windows.bat`** 더블클릭 → 검은 창에 **앱 토큰**이 표시됩니다. 메모하세요.
   (토큰은 `data\app_token.txt` 에도 저장됩니다)
3. Windows 방화벽 허용 창이 뜨면 **허용**
4. 원격 접속 앱(Windows App)은 **X 로 창만 닫으세요. "로그아웃(Sign out)" 하면 앱이 꺼집니다.**

## 6단계. 아이폰 홈 화면에 앱으로 추가
1. 아이폰 Tailscale 이 켜진 상태에서 Safari 로 `http://100.x.x.x:8000` 접속
2. **앱 토큰** 칸에 토큰 입력
3. 모드 `MT5` → 계좌번호 / 비밀번호 / 서버(`ICMarketsSC-Demo` 등) / 심볼 → **연결** → **▶ 시작**
4. Safari 하단 **공유 버튼 → "홈 화면에 추가"** → 이제 아이콘을 눌러 앱처럼 사용합니다.

---

## 자주 묻는 것
- **아이폰을 꺼도 되나요?** 네. 매매는 VPS 에서 돌아가고, 모든 포지션에 브로커 서버 SL 이 걸려 있습니다.
- **VPS 가 재부팅되면?** Windows Update 등으로 재부팅되면 로그인이 되어야 자동 실행됩니다.
  Microsoft 의 무료 도구 **Sysinternals Autologon** 으로 자동 로그인을 설정해 두면 완전 자동입니다.
  MT5 도 함께 자동 실행되게 하려면 MT5 바로가기를 같은 시작프로그램 폴더(`shell:startup`)에 넣으세요.
- **연결이 안 돼요**: 아이폰 Tailscale 이 켜져 있는지, VPS 의 검은 창이 떠 있는지 확인하세요.
- **비용**: VPS 월 사용료 외에 이 앱/Tailscale(개인용)은 무료입니다.
- 처음 몇 주는 반드시 **데모 계좌**로 운영해 보세요.
