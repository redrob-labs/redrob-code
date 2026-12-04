import type { PluginServerContext } from "@getpaseo/plugin/server"
import { runAcpProvider } from "@getpaseo/plugin/server/acp"

export default function contribute(server: PluginServerContext) {
  server.registerProvider(
    runAcpProvider({
      id: "redrob",
      label: "Redrob Code",
      description: "Redrob Code over ACP, billed to your Redrob console workspace",
      icon: "icon.svg",
      command: ["redrob", "acp"],
    }),
  )
  return () => {}
}
