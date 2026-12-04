# Redrob Code for Paseo

[한국어](./README.ko.md)

A [Paseo](https://paseo.sh) plugin that adds Redrob Code as an agent. Paseo runs it over ACP, so
you get Paseo's chat, parallel worktrees and browser tabs with your Redrob console workspace
paying for the models.

## Setup

1. Install [Paseo](https://github.com/getpaseo/paseo/releases/latest).
2. Install [Redrob Code](https://github.com/redrob-labs/redrob-code/releases/latest). On macOS open
   the `.dmg` and move `Redrob Code` to Applications; on Windows run the `-setup.exe`.
3. Sign in. A browser opens; approve the code in the console.

   ```bash
   # macOS Terminal
   "/Applications/Redrob Code.app/Contents/MacOS/redrob" providers login --provider redrob --method "Connect Redrob"
   ```

   ```powershell
   # Windows PowerShell
   & "$env:LOCALAPPDATA\Redrob\bin\redrob.exe" providers login --provider redrob --method "Connect Redrob"
   ```

4. In Paseo, turn on **Settings → Plugins → Enable plugins**, then install this in **Plugin source**:

   ```text
   github:redrob-labs/redrob-code:packages/paseo
   ```

5. Pick **Redrob Code** when you start an agent. Modes are `build` and `plan`.

The plugin looks for `redrob` in `~/.redrob/bin`, then macOS `/Applications/Redrob Code.app` or
Windows `%LOCALAPPDATA%\Redrob\bin`, then PATH.

## Browser

Paseo's browser tools are off by default and run only in the Paseo desktop app. Turn them on in
**Settings → Host → Tools & prompts → Browser**. Redrob Code receives them as MCP tools.
