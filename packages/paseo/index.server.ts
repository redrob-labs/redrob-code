import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { PluginServerContext } from "@getpaseo/plugin/server"
import { runAcpProvider } from "@getpaseo/plugin/server/acp"

// Paseo started from the Dock or Start menu does not see a shell PATH, and the macOS DMG and the
// Windows installers put `redrob` outside it. Look where each installer puts it, then fall back to PATH.
function redrob() {
  const home = homedir()
  const found =
    process.platform === "win32"
      ? [
          join(home, ".redrob", "bin", "redrob.exe"),
          join(process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Redrob", "bin", "redrob.exe"),
        ]
      : [
          join(home, ".redrob", "bin", "redrob"),
          "/Applications/Redrob Code.app/Contents/MacOS/redrob",
          join(home, "Applications", "Redrob Code.app", "Contents", "MacOS", "redrob"),
        ]
  return found.find((path) => existsSync(path)) ?? "redrob"
}

export default function contribute(server: PluginServerContext) {
  server.registerProvider(
    runAcpProvider({
      id: "redrob",
      label: "Redrob Code",
      description: "Redrob Code over ACP, billed to your Redrob console workspace",
      icon: "icon.svg",
      command: [redrob(), "acp"],
    }),
  )
  return () => {}
}
