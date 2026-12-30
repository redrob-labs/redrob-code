import { $ } from "bun"
import { describe, expect, spyOn, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@redrob-code/core/effect/app-node-builder"
import { Global } from "@redrob-code/core/global"
import { Location } from "@redrob-code/core/location"
import { AbsolutePath, RelativePath } from "@redrob-code/core/schema"
import { Snapshot } from "@redrob-code/core/snapshot"
import { DaemonFolder } from "../../src/daemon/folder"

const tmp = async () => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "redrob-daemon-folder-")))

const snapshotLayer = (data: string, directory: string) =>
  AppNodeBuilder.build(Snapshot.node, [
    [Location.node, Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(directory) }))],
    [Global.node, Global.layerWith({ data, config: path.join(data, "config") })],
  ])

/** Capture, change a file, capture, list and restore it: what one step of a session does. */
const roundTrip = (data: string, folder: string) =>
  Effect.gen(function* () {
    const snapshot = yield* Snapshot.Service
    const before = yield* snapshot.capture()
    if (!before) return { before, files: [] as readonly string[], restored: undefined }
    yield* Effect.promise(() => fs.writeFile(path.join(folder, "a.txt"), "two\n"))
    const after = yield* snapshot.capture()
    if (!after) return { before, files: [] as readonly string[], restored: undefined }
    const files = yield* snapshot.files({ from: before, to: after })
    yield* snapshot.restore({ files: new Map([[RelativePath.make("a.txt"), before]]) })
    const restored = yield* Effect.promise(() => fs.readFile(path.join(folder, "a.txt"), "utf8"))
    return { before, files, restored: restored.replaceAll("\r\n", "\n") }
  }).pipe(Effect.provide(snapshotLayer(data, folder)), Effect.runPromise)

describe("DaemonFolder", () => {
  test("creates the folder and writes snapshots off", async () => {
    const root = await tmp()
    const folder = path.join(root, "data", "daemon")
    DaemonFolder.prepare(folder)
    expect(JSON.parse(await fs.readFile(path.join(folder, "redrob.json"), "utf8"))).toEqual({ snapshots: false })
    await fs.rm(root, { recursive: true, force: true })
  })

  test("replaces a stale config file", async () => {
    const folder = await tmp()
    await fs.writeFile(path.join(folder, "redrob.json"), '{"snapshots": true}')
    DaemonFolder.prepare(folder)
    expect(JSON.parse(await fs.readFile(path.join(folder, "redrob.json"), "utf8"))).toEqual({ snapshots: false })
    await fs.rm(folder, { recursive: true, force: true })
  })

  test("a config path it cannot write does not throw", async () => {
    const folder = await tmp()
    // A directory where the file should be makes the write fail on every platform.
    await fs.mkdir(path.join(folder, "redrob.json"))
    const warn = spyOn(console, "warn").mockImplementation(() => undefined)
    expect(() => DaemonFolder.prepare(folder)).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain("Could not disable snapshots")
    warn.mockRestore()
    await fs.rm(folder, { recursive: true, force: true })
  })

  test("a session in the daemon folder records no snapshot", async () => {
    const root = await tmp()
    const folder = path.join(root, "daemon")
    DaemonFolder.prepare(folder)
    await fs.writeFile(path.join(folder, "a.txt"), "one\n")
    const result = await roundTrip(path.join(root, "data"), folder)
    expect(result.before).toBeUndefined()
    expect(
      await fs.stat(path.join(root, "data", "snapshot")).then(
        () => true,
        () => false,
      ),
    ).toBe(false)
    await fs.rm(root, { recursive: true, force: true })
  })

  test("a plain folder without the file still snapshots and reverts", async () => {
    const root = await tmp()
    const folder = path.join(root, "documents")
    await fs.mkdir(folder)
    await fs.writeFile(path.join(folder, "a.txt"), "one\n")
    const result = await roundTrip(path.join(root, "data"), folder)
    expect(result.before).toBeDefined()
    expect(result.files).toEqual([RelativePath.make("a.txt")])
    expect(result.restored).toBe("one\n")
    await fs.rm(root, { recursive: true, force: true })
  })

  test("a repository still snapshots and reverts", async () => {
    const root = await tmp()
    const repo = path.join(root, "repo")
    await fs.mkdir(repo)
    await fs.writeFile(path.join(repo, "a.txt"), "one\n")
    await $`git init`.cwd(repo).quiet()
    await $`git config core.fsmonitor false`.cwd(repo).quiet()
    await $`git config commit.gpgsign false`.cwd(repo).quiet()
    await $`git config user.email test@redrob.test`.cwd(repo).quiet()
    await $`git config user.name Test`.cwd(repo).quiet()
    await $`git add .`.cwd(repo).quiet()
    await $`git commit -m initial`.cwd(repo).quiet()
    const result = await roundTrip(path.join(root, "data"), repo)
    expect(result.before).toBeDefined()
    expect(result.files).toEqual([RelativePath.make("a.txt")])
    expect(result.restored).toBe("one\n")
    await fs.rm(root, { recursive: true, force: true })
  })
})
