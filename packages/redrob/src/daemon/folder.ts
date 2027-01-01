export * as DaemonFolder from "./folder"

import fs from "node:fs"
import path from "node:path"

/**
 * Config of the shared daemon's own working folder. Requests with no directory (desk hand-offs)
 * run there, and it is nobody's project: without this, every step of such a run captured two git
 * snapshot trees of the folder (PLAN-CODE-SPEED-v4 E2). Core `Snapshot.enabled()` reads it.
 */
const CONFIG = { snapshots: false } as const

const CONFIG_TEXT = JSON.stringify(CONFIG, null, 2) + "\n"

/** Create the daemon folder and write its `redrob.json`. A write failure is ignored: snapshots stay on. */
export function prepare(folder: string) {
  fs.mkdirSync(folder, { recursive: true })
  const file = path.join(folder, "redrob.json")
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === CONFIG_TEXT) return
    fs.writeFileSync(file, CONFIG_TEXT)
  } catch (error) {
    console.warn(`Could not disable snapshots in the daemon folder: ${String(error)}`)
  }
}
