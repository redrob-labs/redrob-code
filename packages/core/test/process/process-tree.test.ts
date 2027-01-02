import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Duration, Effect, Exit, Fiber } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { AppProcess } from "@redrob-code/core/process"
import { testEffect } from "../lib/effect"

/**
 * PROGRAM-v6 A3 E5: a `run_skill_script` run that is interrupted or times out ends its whole process tree.
 * The tool spawns through AppProcess with `detached` off Windows and `forceKillAfter` 3 s (tool/run-skill-script.ts);
 * the CrossSpawnSpawner's release kills the tree (`taskkill /T /F` on Windows, the process group elsewhere).
 * The fixture is a node "script" that starts a long-lived child, which starts a grandchild; each writes its pid.
 * The real Chrome and `soffice --headless` smoke belongs to the skill track (Part B).
 */

const it = testEffect(LayerNode.compile(AppProcess.node))
const NODE = process.execPath

/** The same spawn shape as run_skill_script, with node standing in for the Python interpreter. */
const scriptCommand = (file: string, cwd: string) =>
  ChildProcess.make(NODE, [file], {
    cwd,
    stdin: "ignore",
    detached: process.platform !== "win32",
    forceKillAfter: Duration.seconds(3),
  })

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const gone = (pids: number[], timeout = 5_000) =>
  Effect.promise(async () => {
    const end = Date.now() + timeout
    while (Date.now() < end) {
      if (pids.every((pid) => !alive(pid))) return true
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return pids.every((pid) => !alive(pid))
  })

const waitForFile = (file: string) =>
  Effect.promise(async () => {
    for (;;) {
      try {
        return await fs.readFile(file, "utf8")
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
      }
    }
  })

/** Writes the fixture: `tree.js` runs with a depth; depth 0 idles, deeper levels spawn the next level and idle. */
async function fixture(directory: string) {
  const file = path.join(directory, "tree.js")
  const source = [
    "const { spawn } = require('child_process')",
    "const fs = require('fs')",
    "const path = require('path')",
    "const depth = Number(process.argv[2] ?? 2)",
    "fs.writeFileSync(path.join(__dirname, 'pid-' + depth), String(process.pid))",
    "if (depth > 0) spawn(process.execPath, [__filename, String(depth - 1)], { stdio: 'ignore' })",
    "setInterval(() => {}, 60_000)",
  ].join("\n")
  await fs.writeFile(file, source)
  return file
}

const pids = (directory: string) =>
  Effect.gen(function* () {
    const read = (depth: number) => waitForFile(path.join(directory, `pid-${depth}`)).pipe(Effect.map(Number))
    return [yield* read(2), yield* read(1), yield* read(0)]
  })

const withFixture = <A, E, R>(use: (directory: string, file: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => {
      const directory = await fs.mkdtemp(path.join(tmpdir(), "redrob-process-tree-"))
      return { directory, file: await fixture(directory) }
    }),
    ({ directory, file }) => use(directory, file),
    ({ directory }) => Effect.promise(() => fs.rm(directory, { recursive: true, force: true })),
  )

describe("script process tree (PROGRAM-v6 E5)", () => {
  it.live(
    "a timeout leaves no child or grandchild after 5 s",
    withFixture((directory, file) =>
      Effect.gen(function* () {
        const svc = yield* AppProcess.Service
        const exit = yield* Effect.exit(svc.run(scriptCommand(file, directory), { timeout: "1500 millis" }))
        expect(Exit.isFailure(exit)).toBe(true)
        const tree = yield* pids(directory)
        expect(tree).toHaveLength(3)
        expect(yield* gone(tree)).toBe(true)
      }),
    ),
    20_000,
  )

  it.live(
    "an interrupt leaves no child or grandchild after 5 s",
    withFixture((directory, file) =>
      Effect.gen(function* () {
        const svc = yield* AppProcess.Service
        const fiber = yield* svc.run(scriptCommand(file, directory)).pipe(Effect.forkChild)
        const tree = yield* pids(directory)
        expect(tree.every(alive)).toBe(true)
        yield* Fiber.interrupt(fiber)
        expect(yield* gone(tree)).toBe(true)
      }),
    ),
    20_000,
  )
})
