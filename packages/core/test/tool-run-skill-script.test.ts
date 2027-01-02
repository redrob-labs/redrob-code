import fs from "fs/promises"
import { realpathSync } from "fs"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { AgentV2 } from "@redrob-code/core/agent"
import { Database } from "@redrob-code/core/database/database"
import { AppNodeBuilder } from "@redrob-code/core/effect/app-node-builder"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { EventV2 } from "@redrob-code/core/event"
import { Location } from "@redrob-code/core/location"
import { PermissionV2 } from "@redrob-code/core/permission"
import { MobileProfile } from "@redrob-code/core/permission/mobile"
import { RunScope } from "@redrob-code/core/permission/run-scope"
import { PermissionSaved } from "@redrob-code/core/permission/saved"
import { AppProcess } from "@redrob-code/core/process"
import { Project } from "@redrob-code/core/project"
import { ProjectTable } from "@redrob-code/core/project/sql"
import { AbsolutePath } from "@redrob-code/core/schema"
import { SessionV2 } from "@redrob-code/core/session"
import { SessionTable } from "@redrob-code/core/session/sql"
import { SessionStore } from "@redrob-code/core/session/store"
import { SkillV2 } from "@redrob-code/core/skill"
import { RunSkillScriptTool } from "@redrob-code/core/tool/run-skill-script"
import { ToolRegistry } from "@redrob-code/core/tool/registry"
import { ToolOutputStore } from "@redrob-code/core/tool-output-store"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { executeTool, toolIdentity } from "./lib/tool"

/**
 * run_skill_script at the tool boundary with a hand-off run scope: PROGRAM-v6 H1 item 4 (the script resolves from
 * the scope root, not the listed folder, and runs with no ask) and A3 E5 (a timeout or an interrupt ends the
 * script's whole process tree within 5 s). Needs a Python 3 on PATH, as the tool does.
 */

const DIGEST = "d".repeat(64)

/** Idles after writing its pid into the run folder; above depth 0 it first starts the next depth. */
const TREE = [
  "import os, subprocess, sys, time",
  "depth = int(sys.argv[1]) if len(sys.argv) > 1 else 2",
  "open('pid-' + str(depth), 'w').write(str(os.getpid()))",
  "if depth > 0: subprocess.Popen([sys.executable, __file__, str(depth - 1)])",
  "time.sleep(600)",
].join("\n")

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
    while (Date.now() < end && pids.some(alive)) await new Promise((resolve) => setTimeout(resolve, 50))
    return !pids.some(alive)
  })

/** The three pids of the fixture tree, once each level has written its file. */
const treePids = (directory: string) =>
  Effect.promise(async () => {
    const read = async (depth: number) => {
      for (;;) {
        const text = await fs.readFile(path.join(directory, `pid-${depth}`), "utf8").catch(() => "")
        if (text !== "") return Number(text)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    return [await read(2), await read(1), await read(0)]
  })

type Harness = {
  readonly sessionID: SessionV2.ID
  readonly runDir: string
  readonly asked: () => number
  readonly call: (script: string, timeout?: number) => ReturnType<typeof executeTool>
}

/**
 * A session whose skill list resolves `kbd` to a V2 copy while its run scope roots `kbd` at the accepted install,
 * granted a run folder in the hand-off's `edits` mode, with the real permission service deciding.
 */
const withHarness = <A, E>(name: string, use: (harness: Harness) => Effect.Effect<A, E, ToolRegistry.Service>) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(
    Effect.flatMap((tmp) =>
      Effect.gen(function* () {
        const sessionID = SessionV2.ID.make(`ses_run_script_${name}`)
        const base = realpathSync.native(tmp.path)
        const listedDir = path.join(base, "v2", "kbd")
        const scopeRoot = path.join(base, "v1", "kbd")
        const runDir = path.join(base, "run")
        const packageFiles = {
          "SKILL.md": "---\nname: kbd\ndescription: accepted\n---\n# accepted",
          "scripts/run.py": "print('accepted root')",
          "scripts/tree.py": TREE,
        }
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(listedDir, "scripts"), { recursive: true })
          await fs.mkdir(path.join(scopeRoot, "scripts"), { recursive: true })
          await fs.mkdir(runDir, { recursive: true })
          await fs.writeFile(path.join(listedDir, "SKILL.md"), "---\nname: kbd\ndescription: newer\n---\n# newer")
          await fs.writeFile(path.join(listedDir, "scripts", "run.py"), "print('listed copy')")
          for (const [file, text] of Object.entries(packageFiles)) await fs.writeFile(path.join(scopeRoot, file), text)
        })
        const listed: SkillV2.Info = {
          name: "kbd",
          description: "newer",
          location: AbsolutePath.make(path.join(listedDir, "SKILL.md")),
          content: "# newer",
        }
        const skills = Layer.succeed(
          SkillV2.Service,
          SkillV2.Service.of({
            transform: () => Effect.die("unused"),
            reload: () => Effect.die("unused"),
            sources: () => Effect.die("unused"),
            list: () => Effect.succeed([listed]),
          }),
        )
        const graph = AppNodeBuilder.build(
          LayerNode.group([
            Database.node,
            EventV2.node,
            SessionStore.node,
            PermissionSaved.node,
            AgentV2.node,
            PermissionV2.node,
            AppProcess.node,
            ToolRegistry.node,
            ToolRegistry.toolsNode,
            RunSkillScriptTool.node,
          ]),
          [
            [
              Location.node,
              Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(base) }))),
            ],
            [SkillV2.node, skills],
            [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
          ],
        )

        return yield* Effect.gen(function* () {
          const { db } = yield* Database.Service
          yield* db
            .insert(ProjectTable)
            .values({ id: Project.ID.global, worktree: AbsolutePath.make(base), sandboxes: [] })
            .onConflictDoNothing()
            .run()
            .pipe(Effect.orDie)
          yield* db
            .insert(SessionTable)
            .values({
              id: sessionID,
              project_id: Project.ID.global,
              slug: name,
              directory: base,
              title: name,
              version: "test",
              agent: "build",
            })
            .onConflictDoNothing()
            .run()
            .pipe(Effect.orDie)
          let asks = 0
          const events = yield* EventV2.Service
          const unsubscribe = yield* events.listen((event) =>
            Effect.sync(() => {
              if (event.type === PermissionV2.Event.Asked.type) asks++
            }),
          )
          yield* Effect.addFinalizer(() => unsubscribe)

          MobileProfile.clearGrant(sessionID)
          MobileProfile.mark(sessionID, "edits")
          expect(MobileProfile.grant(sessionID, runDir)).toBe(true)
          RunScope.set({
            sessionId: sessionID,
            skill: "kbd",
            version: "1.0.0",
            digest: DIGEST,
            root: scopeRoot,
            entries: new Set(["scripts/run.py", "scripts/tree.py"]),
            maxScriptRuns: 10,
            files: new Map(
              Object.entries(packageFiles).map(([file, text]) => [file, RunScope.sha256(Buffer.from(text))]),
            ),
          })
          // The hand-off preload marks the skill loaded (skill/activation.ts).
          MobileProfile.skillState(sessionID).loaded.add("kbd")
          const registry = yield* ToolRegistry.Service
          // The agent's own rule asks; only the run scope decision (permission/mobile.ts) lets the script through.
          const agents = yield* AgentV2.Service
          yield* agents.transform((editor) =>
            editor.update(toolIdentity.agent, (agent) => {
              agent.permissions = [{ action: RunSkillScriptTool.name, resource: "*", effect: "ask" }]
            }),
          )
          let id = 0
          const call = (script: string, timeout?: number) =>
            executeTool(registry, {
              sessionID,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: `call-run-${++id}`,
                name: RunSkillScriptTool.name,
                input: { skill: "kbd", script, ...(timeout === undefined ? {} : { timeout }) },
              },
            })
          return yield* use({ sessionID, runDir, asked: () => asks, call }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                MobileProfile.clearGrant(sessionID)
                MobileProfile.unmark(sessionID)
              }),
            ),
          )
        }).pipe(Effect.provide(graph))
      }),
    ),
  )

describe("run_skill_script with a run scope", () => {
  it.live(
    "runs the first script from the scope root, not the listed folder, with no ask",
    () =>
      withHarness("root", ({ asked, call }) =>
        Effect.gen(function* () {
          const result = yield* call("scripts/run.py").pipe(Effect.timeout("30 seconds"))
          expect(result).toMatchObject({ type: "text" })
          expect(result.value).toContain("accepted root")
          expect(result.value).not.toContain("listed copy")
          expect(result.value).toContain("Script exited with code 0.")
          expect(asked()).toBe(0)
        }),
      ),
    60_000,
  )

  it.live(
    "a timeout ends the script, its child and its grandchild within 5 s (E5)",
    () =>
      withHarness("timeout", ({ runDir, asked, call }) =>
        Effect.gen(function* () {
          const fiber = yield* call("scripts/tree.py", 2).pipe(Effect.forkChild)
          const tree = yield* treePids(runDir)
          const result = yield* Fiber.join(fiber)
          expect(result.value).toContain("Script timed out before completion.")
          expect(yield* gone(tree)).toBe(true)
          expect(asked()).toBe(0)
        }),
      ),
    60_000,
  )

  it.live(
    "an interrupt ends the script, its child and its grandchild within 5 s (E5)",
    () =>
      withHarness("interrupt", ({ runDir, call }) =>
        Effect.gen(function* () {
          const fiber = yield* call("scripts/tree.py").pipe(Effect.forkChild)
          const tree = yield* treePids(runDir)
          expect(tree.every(alive)).toBe(true)
          yield* Fiber.interrupt(fiber)
          expect(yield* gone(tree)).toBe(true)
        }),
      ),
    60_000,
  )
})
