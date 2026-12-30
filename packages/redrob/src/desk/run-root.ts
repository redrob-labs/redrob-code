/**
 * Where a hand-off run writes (SPEC-P1-P5 v4, 6.3 step 4): a port of console
 * `korea-business-docs/scripts/pipeline/pack.py` `run_root()`. `Documents/Redrob`, or
 * `<system drive>\Redrob` on Windows when Documents sits under OneDrive (a synced folder makes
 * every intermediate file an upload). Each run gets `<YYYYMMDD-HHMMSS>-<runId first 8>/assets`.
 */
import { execFile } from "node:child_process"
import { mkdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"

/** The user's Documents folder (Windows: the shell folder, which OneDrive may have moved). */
export async function documentsDir(): Promise<string> {
  if (process.platform === "win32") {
    // PowerShell prints UTF-8 so a Korean path survives (`reg query` uses the console code page).
    const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetFolderPath('MyDocuments')"
    const found = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      timeout: 5_000,
      encoding: "utf8",
    }).then(
      (r) => r.stdout.trim(),
      () => "",
    )
    if (found && path.win32.isAbsolute(found)) return found
  }
  return path.join(homedir(), "Documents")
}

/** PURE. `pack.py` `run_root()`: the folder that holds the run folders. */
export function runRoot(
  documents: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const lib = platform === "win32" ? path.win32 : path.posix
  const docs = lib.normalize(documents)
  if (platform === "win32") {
    const low = docs.toLowerCase()
    const synced = ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]
      .map((key) => env[key])
      .filter((value): value is string => !!value)
      .map((value) => lib.normalize(value).toLowerCase().replace(/\\+$/, ""))
    const underSync = synced.some((s) => low === s || low.startsWith(s + "\\"))
    const named = docs.split(/[\\/]/).some((part) => part.toLowerCase().startsWith("onedrive"))
    if (underSync || named) return lib.join((env.SystemDrive || "C:") + "\\", "Redrob")
  }
  return lib.join(docs, "Redrob")
}

/** PURE. The run folder's leaf: local time, then the run id's first 8 characters. */
export function runLeaf(runId: string, now: Date): string {
  const two = (n: number) => String(n).padStart(2, "0")
  const day = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`
  const time = `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`
  return `${day}-${time}-${runId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 8)}`
}

/**
 * Makes a new run folder with `assets/` under `root` and returns both canonical. The leaf is made
 * without `recursive`, so an existing folder (or a link planted at that name) is refused.
 */
export async function makeRunFolder(
  runId: string,
  root: string,
  now = new Date(),
): Promise<{ folder: string; assets: string }> {
  await mkdir(root, { recursive: true })
  const made = path.join(await realpath(root), runLeaf(runId, now))
  await mkdir(made)
  await mkdir(path.join(made, "assets"))
  const folder = await realpath(made)
  return { folder, assets: path.join(folder, "assets") }
}
