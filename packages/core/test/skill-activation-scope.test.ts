import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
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
import { Project } from "@redrob-code/core/project"
import { ProjectTable } from "@redrob-code/core/project/sql"
import { AbsolutePath } from "@redrob-code/core/schema"
import { SessionV2 } from "@redrob-code/core/session"
import { SessionTable } from "@redrob-code/core/session/sql"
import { SessionStore } from "@redrob-code/core/session/store"
import { SkillV2 } from "@redrob-code/core/skill"
import { SkillActivation } from "@redrob-code/core/skill/activation"
import { SkillTool } from "@redrob-code/core/tool/skill"
import { ToolRegistry } from "@redrob-code/core/tool/registry"
import { ToolOutputStore } from "@redrob-code/core/tool-output-store"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

/** PROGRAM-v6 H1 item 4: a hand-off session's preload reads the skill from its run scope root. */

const sessionID = SessionV2.ID.make("ses_skill_scope_test")
const DIGEST = "e".repeat(64)

const at = (directory: string) =>
  Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) })))

describe("SkillActivation.preload with a run scope", () => {
  it.live("loads SKILL.md from the scope root, not from the listed folder", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          // The skill list resolves `kbd` to V2's per-file copy; the accepted package sits in the V1 install.
          const listedDir = path.join(tmp.path, "v2", "kbd")
          const scopeRoot = path.join(tmp.path, "v1", "kbd")
          yield* Effect.promise(async () => {
            await fs.mkdir(listedDir, { recursive: true })
            await fs.mkdir(path.join(scopeRoot, "scripts"), { recursive: true })
            await fs.writeFile(path.join(listedDir, "SKILL.md"), "---\nname: kbd\ndescription: newer\n---\n# newer")
            await fs.writeFile(
              path.join(scopeRoot, "SKILL.md"),
              "---\nname: kbd\ndescription: accepted\n---\n# accepted\n\nRun scripts/run.py",
            )
            await fs.writeFile(path.join(scopeRoot, "scripts", "run.py"), "print(1)")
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
              ToolRegistry.node,
              ToolRegistry.toolsNode,
              SkillTool.node,
            ]),
            [
              [Location.node, at(tmp.path)],
              [SkillV2.node, skills],
              [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
            ],
          )

          return yield* Effect.gen(function* () {
            const { db } = yield* Database.Service
            yield* db
              .insert(ProjectTable)
              .values({ id: Project.ID.global, worktree: AbsolutePath.make(tmp.path), sandboxes: [] })
              .onConflictDoNothing()
              .run()
              .pipe(Effect.orDie)
            yield* db
              .insert(SessionTable)
              .values({
                id: sessionID,
                project_id: Project.ID.global,
                slug: "scope",
                directory: tmp.path,
                title: "scope",
                version: "test",
                agent: "test",
              })
              .onConflictDoNothing()
              .run()
              .pipe(Effect.orDie)
            const agents = yield* AgentV2.Service
            yield* agents.transform((editor) =>
              editor.update(AgentV2.ID.make("test"), (agent) => {
                agent.permissions = [{ action: "skill", resource: "*", effect: "allow" }]
              }),
            )
            const seen: Array<{ type: string; data: unknown }> = []
            const events = yield* EventV2.Service
            const unsubscribe = yield* events.listen((event) => Effect.sync(() => seen.push(event)))
            yield* Effect.addFinalizer(() => unsubscribe)
            const synthetic = () => seen.filter((event) => event.type === "session.next.synthetic")

            MobileProfile.clearGrant(sessionID)
            RunScope.set({
              sessionId: sessionID,
              skill: "kbd",
              version: "1.0.0",
              digest: DIGEST,
              root: scopeRoot,
              entries: new Set(["scripts/run.py"]),
              maxScriptRuns: 10,
              files: new Map(),
            })
            expect(yield* Effect.promise(() => SkillActivation.preloadAt(tmp.path, { sessionID, name: "kbd" }))).toBe(
              true,
            )
            expect(synthetic()).toHaveLength(1)
            const text = (synthetic()[0]!.data as { text: string }).text
            expect(text).toContain("# accepted\n\nRun scripts/run.py")
            expect(text).not.toContain("# newer")
            expect(text).toContain(`Base directory for this skill: ${scopeRoot}`)
            expect(text).toContain(path.join(scopeRoot, "scripts", "run.py"))
            expect(MobileProfile.skillState(sessionID).loaded.has("kbd")).toBe(true)

            // Without a scope the listed folder is what loads, as today.
            MobileProfile.clearGrant(sessionID)
            expect(yield* Effect.promise(() => SkillActivation.preloadAt(tmp.path, { sessionID, name: "kbd" }))).toBe(
              true,
            )
            expect((synthetic()[1]!.data as { text: string }).text).toContain("# newer")

            // A scope whose root has no readable SKILL.md loads nothing, never the listed copy from another tree.
            MobileProfile.clearGrant(sessionID)
            RunScope.set({
              sessionId: sessionID,
              skill: "kbd",
              version: "1.0.0",
              digest: DIGEST,
              root: scopeRoot,
              entries: new Set(["scripts/run.py"]),
              maxScriptRuns: 10,
              files: new Map(),
            })
            yield* Effect.promise(() => fs.rm(path.join(scopeRoot, "SKILL.md")))
            expect(yield* Effect.promise(() => SkillActivation.preloadAt(tmp.path, { sessionID, name: "kbd" }))).toBe(
              false,
            )
            expect(synthetic()).toHaveLength(2)
            expect(MobileProfile.skillState(sessionID).loaded.has("kbd")).toBe(false)
            MobileProfile.clearGrant(sessionID)
          }).pipe(Effect.provide(graph))
        }),
      ),
    ),
  )
})
