# Paseo용 레드롭 코드

[English](./README.md)

[Paseo](https://paseo.sh)에 레드롭 코드를 에이전트로 넣는 플러그인이에요. Paseo가 ACP로 레드롭 코드를
돌려서, Paseo의 채팅·병렬 워크트리·브라우저 탭을 그대로 쓰고 모델 비용은 레드롭 콘솔 워크스페이스에서 나가요.

## 설치

1. [Paseo](https://github.com/getpaseo/paseo/releases/latest)를 설치해요.
2. 레드롭 코드를 설치하고 로그인해요.

   ```bash
   curl -fsSL https://raw.githubusercontent.com/redrob-labs/redrob-code/main/install | bash
   redrob providers login --provider redrob
   ```

   Windows: `irm https://raw.githubusercontent.com/redrob-labs/redrob-code/main/install.ps1 | iex`

3. Paseo에서 **Settings → Plugins → Enable plugins**를 켜고 설치해요.

   ```bash
   paseo plugin add github:redrob-labs/redrob-code:packages/paseo
   ```

4. 에이전트를 시작할 때 **Redrob Code**를 골라요. 모드는 `build`, `plan`이에요.

## 브라우저

Paseo 브라우저 도구는 기본으로 꺼져 있고, Paseo 데스크톱 앱에서만 돼요.
**Settings → Host → Tools & prompts → Browser**에서 켜요. 레드롭 코드는 이 도구를 MCP로 받아요.
