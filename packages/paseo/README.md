# Redrob Code for Paseo

[한국어](./README.ko.md)

A [Paseo](https://paseo.sh) plugin that adds Redrob Code as an agent. Paseo runs it over ACP, so
you get Paseo's chat, parallel worktrees and browser tabs with your Redrob console workspace
paying for the models.

## Setup

1. Install [Paseo](https://github.com/getpaseo/paseo/releases/latest).
2. Install Redrob Code and sign in:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/redrob-labs/redrob-code/main/install | bash
   redrob providers login --provider redrob
   ```

   On Windows: `irm https://raw.githubusercontent.com/redrob-labs/redrob-code/main/install.ps1 | iex`

3. In Paseo, turn on **Settings → Plugins → Enable plugins**, then install:

   ```bash
   paseo plugin add github:redrob-labs/redrob-code:packages/paseo
   ```

4. Pick **Redrob Code** when you start an agent. Modes are `build` and `plan`.

## Browser

Paseo's browser tools are off by default and run only in the Paseo desktop app. Turn them on in
**Settings → Host → Tools & prompts → Browser**. Redrob Code receives them as MCP tools.
