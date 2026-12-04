# Paseo용 레드롭 코드

[English](./README.md)

[Paseo](https://paseo.sh)에 레드롭 코드를 에이전트로 넣는 플러그인이에요. Paseo가 ACP로 레드롭 코드를
돌려서, Paseo의 채팅·병렬 워크트리·브라우저 탭을 그대로 쓰고 모델 비용은 레드롭 콘솔 워크스페이스에서 나가요.

## 설치

1. [Paseo](https://github.com/getpaseo/paseo/releases/latest)를 설치해요.
2. [레드롭 코드](https://github.com/redrob-labs/redrob-code/releases/latest)를 설치해요.
   macOS는 `.dmg`를 열어 `Redrob Code`를 응용 프로그램 폴더로 옮기고, Windows는 `-setup.exe`를 실행해요.
3. 로그인해요. 브라우저가 열리면 콘솔에서 코드를 승인해요.

   ```bash
   # macOS 터미널
   "/Applications/Redrob Code.app/Contents/MacOS/redrob" providers login --provider redrob --method "Connect Redrob"
   ```

   ```powershell
   # Windows PowerShell
   & "$env:LOCALAPPDATA\Redrob\bin\redrob.exe" providers login --provider redrob --method "Connect Redrob"
   ```

4. Paseo에서 **Settings → Plugins → Enable plugins**를 켜고, **Plugin source**에 아래를 넣어 설치해요.

   ```text
   github:redrob-labs/redrob-code:packages/paseo
   ```

5. 에이전트를 시작할 때 **Redrob Code**를 골라요. 모드는 `build`, `plan`이에요.

플러그인은 `~/.redrob/bin`, macOS `/Applications/Redrob Code.app`, Windows `%LOCALAPPDATA%\Redrob\bin`
순서로 `redrob`을 찾고, 없으면 PATH를 써요.

## 브라우저

Paseo 브라우저 도구는 기본으로 꺼져 있고, Paseo 데스크톱 앱에서만 돼요.
**Settings → Host → Tools & prompts → Browser**에서 켜요. 레드롭 코드는 이 도구를 MCP로 받아요.
