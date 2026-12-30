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
import { toolIdentity, executeTool, settleTool, toolDefinitions } from "./lib/tool"

const sessionID = SessionV2.ID.make("ses_skill_tool_test")

const at = (directory: string) =>
  Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) })))

describe("SkillTool", () => {
  it.live("activation preload", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const directory = path.join(tmp.path, "effect")
          const reference = path.join(directory, "reference.md")
          yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))
          yield* Effect.promise(() =>
            Promise.all([fs.writeFile(path.join(directory, "SKILL.md"), "unused"), fs.writeFile(reference, "r")]),
          )
          const info: SkillV2.Info = {
            name: "effect",
            description: "Use Effect",
            location: AbsolutePath.make(path.join(directory, "SKILL.md")),
            content: "# Effect\n\nGuidance",
          }
          const skills = Layer.succeed(
            SkillV2.Service,
            SkillV2.Service.of({
              transform: () => Effect.die("unused"),
              reload: () => Effect.die("unused"),
              sources: () => Effect.die("unused"),
              list: () => Effect.succeed([info]),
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
                slug: "preload",
                directory: tmp.path,
                title: "preload",
                version: "test",
                agent: "test",
              })
              .onConflictDoNothing()
              .run()
              .pipe(Effect.orDie)
            const agents = yield* AgentV2.Service
            const rule = (effect: "allow" | "ask" | "deny") =>
              agents.transform((editor) =>
                editor.update(AgentV2.ID.make("test"), (agent) => {
                  agent.permissions = [{ action: "skill", resource: "*", effect }]
                }),
              )
            const seen: Array<{ type: string; data: unknown }> = []
            const events = yield* EventV2.Service
            const unsubscribe = yield* events.listen((event) => Effect.sync(() => seen.push(event)))
            yield* Effect.addFinalizer(() => unsubscribe)
            const preload = (name: string) =>
              Effect.promise(() => SkillActivation.preloadAt(tmp.path, { sessionID, name }))
            const synthetic = () => seen.filter((event) => event.type === "session.next.synthetic")
            const asked = () => seen.filter((event) => event.type === PermissionV2.Event.Asked.type)

            // Allowed: one synthetic message with exactly the skill tool's model text, and the skill is loaded.
            MobileProfile.clearGrant(sessionID)
            yield* rule("allow")
            expect(yield* preload("effect")).toBe(true)
            expect(synthetic()).toHaveLength(1)
            expect((synthetic()[0]!.data as { text: string }).text).toBe(SkillTool.toModelOutput(info, [reference]))
            expect(MobileProfile.skillState(sessionID).loaded.has("effect")).toBe(true)

            // Ask, deny and a missing skill do nothing: no card, no message, nothing loaded.
            for (const effect of ["ask", "deny"] as const) {
              MobileProfile.clearGrant(sessionID)
              yield* rule(effect)
              expect(yield* preload("effect")).toBe(false)
            }
            yield* rule("allow")
            expect(yield* preload("renamed")).toBe(false)
            const elsewhere = path.join(tmp.path, "other")
            expect(
              yield* Effect.promise(() => SkillActivation.preloadAt(elsewhere, { sessionID, name: "effect" })),
            ).toBe(false)
            expect(synthetic()).toHaveLength(1)
            expect(asked()).toHaveLength(0)
            expect(MobileProfile.skillState(sessionID).loaded.size).toBe(0)

            // The executor's local line (401) goes in as one synthetic message; another folder has none.
            const line = "Redrob Drive stopped answering; the PC run was not finished."
            expect(yield* Effect.promise(() => SkillActivation.noteAt(tmp.path, { sessionID, text: line }))).toBe(true)
            expect(yield* Effect.promise(() => SkillActivation.noteAt(elsewhere, { sessionID, text: line }))).toBe(
              false,
            )
            expect(synthetic()).toHaveLength(2)
            expect((synthetic()[1]!.data as { text: string }).text).toBe(line)
            MobileProfile.clearGrant(sessionID)
          }).pipe(Effect.provide(graph))
        }),
      ),
    ),
  )

  it.live("lists available skills, authorizes the selected name, and loads model-facing content", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const directory = path.join(tmp.path, "effect")
          const location = path.join(directory, "SKILL.md")
          const reference = path.join(directory, "reference.md")
          yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))
          yield* Effect.promise(() =>
            Promise.all([fs.writeFile(location, "unused"), fs.writeFile(reference, "reference")]),
          )

          const info: SkillV2.Info = {
            name: "effect",
            description: "Use Effect",
            location: AbsolutePath.make(location),
            content: "# Effect\n\nGuidance",
          }
          let current = [info]
          const assertions: PermissionV2.AssertInput[] = []
          let deny = false
          const permission = Layer.succeed(
            PermissionV2.Service,
            PermissionV2.Service.of({
              assert: (input) =>
                Effect.sync(() => assertions.push(input)).pipe(
                  Effect.andThen(deny ? Effect.fail(new PermissionV2.BlockedError({ rules: [] })) : Effect.void),
                ),
              ask: () => Effect.die("unused"),
              reply: () => Effect.die("unused"),
              get: () => Effect.die("unused"),
              forSession: () => Effect.die("unused"),
              list: () => Effect.die("unused"),
            }),
          )
          const skills = Layer.succeed(
            SkillV2.Service,
            SkillV2.Service.of({
              transform: (_transform) => Effect.die("unused"),
              reload: () => Effect.die("unused"),
              sources: () => Effect.die("unused"),
              list: () => Effect.succeed(current),
            }),
          )
          const skillToolLayer = AppNodeBuilder.build(
            LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, SkillTool.node]),
            [
              [PermissionV2.node, permission],
              [SkillV2.node, skills],
              [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
              [Location.node, at(tmp.path)],
            ],
          )

          return yield* Effect.gen(function* () {
            const registry = yield* ToolRegistry.Service
            expect((yield* toolDefinitions(registry))[0]).toMatchObject({
              name: "skill",
              description: SkillTool.description,
            })
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-skill", name: "skill", input: { name: "effect" } },
              }),
            ).toEqual({
              type: "text",
              value: SkillTool.toModelOutput(info, [reference]),
            })
            expect(SkillTool.toModelOutput(info, [reference])).toContain(`Base directory for this skill: ${directory}`)
            expect(
              yield* settleTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-skill-overflow", name: "skill", input: { name: "effect" } },
              }),
            ).toMatchObject({
              result: { type: "text", value: SkillTool.toModelOutput(info, [reference]) },
              output: { structured: { name: "effect" } },
            })
            expect(assertions).toMatchObject([
              { sessionID, action: "skill", resources: ["effect"], save: ["effect"] },
              { sessionID, action: "skill", resources: ["effect"], save: ["effect"] },
            ])
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-missing-skill", name: "skill", input: { name: "missing" } },
              }),
            ).toEqual({ type: "error", value: "Unable to load skill missing" })
            // A successful load is recorded for this session (run_skill_script needs it); a failed one is not.
            expect([...MobileProfile.skillState(sessionID).loaded]).toEqual(["effect"])
            MobileProfile.clearGrant(sessionID)
            deny = true
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-denied-skill", name: "skill", input: { name: "effect" } },
              }),
            ).toEqual({ type: "error", value: "Unable to load skill effect" })
            expect(MobileProfile.skillState(sessionID).loaded.has("effect")).toBe(false)
            deny = false
            const flat = SkillV2.Info.make({
              name: "public",
              description: "Public guidance",
              location: AbsolutePath.make(path.join(tmp.path, "public.md")),
              content: "Public",
            })
            yield* Effect.promise(() =>
              Promise.all([
                fs.writeFile(flat.location, "public"),
                fs.writeFile(path.join(tmp.path, "secret.md"), "secret"),
              ]),
            )
            current = [flat]
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-flat-skill", name: "skill", input: { name: "public" } },
              }),
            ).toEqual({ type: "text", value: SkillTool.toModelOutput(flat, []) })
          }).pipe(Effect.provide(skillToolLayer))
        }),
      ),
    ),
  )
})
