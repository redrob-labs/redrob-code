import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { AgentV2 } from "@redrob-code/core/agent"
import { Database } from "@redrob-code/core/database/database"
import { AppNodeBuilder } from "@redrob-code/core/effect/app-node-builder"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { EventV2 } from "@redrob-code/core/event"
import { Global } from "@redrob-code/core/global"
import { Location } from "@redrob-code/core/location"
import { LocationMutation } from "@redrob-code/core/location-mutation"
import { PermissionV2 } from "@redrob-code/core/permission"
import { MobileProfile } from "@redrob-code/core/permission/mobile"
import { PermissionSaved } from "@redrob-code/core/permission/saved"
import { AgentPlugin } from "@redrob-code/core/plugin/agent"
import { Project } from "@redrob-code/core/project"
import { ProjectTable } from "@redrob-code/core/project/sql"
import { AbsolutePath } from "@redrob-code/core/schema"
import { SessionV2 } from "@redrob-code/core/session"
import { SessionTable } from "@redrob-code/core/session/sql"
import { SessionStore } from "@redrob-code/core/session/store"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { agentHost, host } from "../plugin/host"

const current = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory: AbsolutePath.make("/project") })),
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      EventV2.node,
      SessionStore.node,
      PermissionSaved.node,
      AgentV2.node,
      PermissionV2.node,
    ]),
    [[Location.node, current]],
  ),
)

const sessionID = SessionV2.ID.make("ses_grant")
const slash = (value: string) => value.replaceAll("\\", "/")
const folders: string[] = []

/** A fresh canonical temp folder, removed after the test. */
function folder(name = "grant"): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `redrob-c1-${name}-`)))
  folders.push(dir)
  return dir
}

/** A directory link (a junction on Windows, which needs no admin rights). */
function link(target: string, at: string) {
  fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir")
}

afterEach(() => {
  MobileProfile.unmark(sessionID)
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function setup(rules: PermissionV2.Ruleset = []) {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "grant",
        directory: "/project",
        title: "grant",
        version: "test",
        agent: "test",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const agents = yield* AgentV2.Service
    yield* agents.transform((editor) =>
      editor.update(AgentV2.ID.make("test"), (agent) => {
        agent.permissions = [...rules]
      }),
    )
    MobileProfile.mark(sessionID, "edits")
  })
}

/** Start an assert and return once its request is pending. */
function pend(input: Partial<PermissionV2.AssertInput> & { id: PermissionV2.ID; action: string; resources: string[] }) {
  return Effect.gen(function* () {
    const service = yield* PermissionV2.Service
    const events = yield* EventV2.Service
    const asked = yield* Deferred.make<void>()
    const unsubscribe = yield* events.listen((event) =>
      event.type === PermissionV2.Event.Asked.type && (event.data as PermissionV2.Request).id === input.id
        ? Deferred.succeed(asked, undefined).pipe(Effect.asVoid)
        : Effect.void,
    )
    yield* Effect.addFinalizer(() => unsubscribe)
    const fiber = yield* service.assert({ sessionID, ...input }).pipe(Effect.forkScoped)
    yield* Deferred.await(asked)
    return fiber
  })
}

describe("mobile session folder grant", () => {
  it.effect("mobile always grants folder without saving", () =>
    Effect.gen(function* () {
      yield* setup()
      const root = folder()
      const other = folder("other")
      const service = yield* PermissionV2.Service
      const saved = yield* PermissionSaved.Service

      const outside = yield* pend({
        id: PermissionV2.ID.create("per_dir"),
        action: "external_directory",
        resources: [slash(path.join(root, "*"))],
        save: [slash(path.join(root, "*"))],
      })
      const inside = yield* pend({
        id: PermissionV2.ID.create("per_inside"),
        action: "edit",
        resources: [slash(path.join(root, "brief.md"))],
        save: ["*"],
      })
      const elsewhere = yield* pend({
        id: PermissionV2.ID.create("per_elsewhere"),
        action: "edit",
        resources: [slash(path.join(other, "brief.md"))],
        save: ["*"],
      })
      yield* service.reply({ requestID: PermissionV2.ID.create("per_dir"), reply: "always" })
      yield* Fiber.join(outside)
      // The pending edit inside the folder goes through; the one outside still asks.
      yield* Fiber.join(inside)
      expect((yield* service.list()).map((request) => request.id)).toEqual([PermissionV2.ID.create("per_elsewhere")])
      expect(MobileProfile.grantRoot(sessionID)).toBe(root)
      expect(yield* saved.list()).toEqual([])
      // Later requests inside the folder run; commands there still ask.
      expect(
        yield* service.ask({ sessionID, action: "edit", resources: [slash(path.join(root, "x", "new.md"))] }),
      ).toMatchObject({ effect: "allow" })
      expect(yield* service.ask({ sessionID, action: "bash", resources: [`type ${root}\\brief.md > x`] })).toMatchObject({
        effect: "ask",
      })
      yield* service.reply({ requestID: PermissionV2.ID.create("per_elsewhere"), reply: "reject" })
      yield* Fiber.await(elsewhere)
    }),
  )

  it.effect("mobile always on edit acts as once", () =>
    Effect.gen(function* () {
      yield* setup()
      const root = folder()
      const service = yield* PermissionV2.Service
      const saved = yield* PermissionSaved.Service
      const file = slash(path.join(root, "brief.md"))

      const edit = yield* pend({ id: PermissionV2.ID.create("per_edit"), action: "edit", resources: [file], save: ["*"] })
      yield* service.reply({ requestID: PermissionV2.ID.create("per_edit"), reply: "always" })
      yield* Fiber.join(edit)
      const read = yield* pend({ id: PermissionV2.ID.create("per_read"), action: "read", resources: [file], save: ["*"] })
      yield* service.reply({ requestID: PermissionV2.ID.create("per_read"), reply: "always" })
      yield* Fiber.join(read)
      // An outside folder that offered no `save` (it did not exist yet) is not granted either.
      const missing = yield* pend({
        id: PermissionV2.ID.create("per_missing"),
        action: "external_directory",
        resources: [slash(path.join(root, "*"))],
      })
      yield* service.reply({ requestID: PermissionV2.ID.create("per_missing"), reply: "always" })
      yield* Fiber.join(missing)

      expect(yield* saved.list()).toEqual([])
      expect(MobileProfile.grantRoot(sessionID)).toBeUndefined()
      expect(yield* service.ask({ sessionID, action: "edit", resources: [file], save: ["*"] })).toMatchObject({
        effect: "ask",
      })
    }),
  )

  it.effect("skill root read only", () =>
    Effect.gen(function* () {
      const agents = yield* AgentV2.Service
      yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
        Effect.provideService(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make("/project") }))),
      )
      const build = (yield* agents.get(AgentV2.defaultID))!.permissions
      yield* setup(build)
      const service = yield* PermissionV2.Service
      const skill = slash(path.join(Global.Path.cache, "skills", "4955f2f1", "korea-business-docs", "references"))

      // Reading the installed skill's files asks nothing; writing there still asks.
      expect(
        yield* service.ask({
          sessionID,
          action: "external_directory",
          resources: [`${skill}/*`],
          save: [`${skill}/*`],
          metadata: { intent: "read" },
        }),
      ).toMatchObject({ effect: "allow" })
      expect(
        yield* service.ask({ sessionID, action: "external_directory", resources: [`${skill}/*`], save: [`${skill}/*`] }),
      ).toMatchObject({ effect: "ask" })
      expect(yield* service.ask({ sessionID, action: "edit", resources: [`${skill}/pc-pipeline.md`] })).toMatchObject({
        effect: "ask",
      })
      // A read outside the skill roots still asks, read or not.
      expect(
        yield* service.ask({
          sessionID,
          action: "external_directory",
          resources: [slash(path.join(folder(), "*"))],
          metadata: { intent: "read" },
        }),
      ).toMatchObject({ effect: "ask" })
    }),
  )

  it.live("skill root read only: a junction in the skill root does not escape", () =>
    Effect.gen(function* () {
      const skills = folder("skills")
      const secret = folder("secret")
      link(secret, path.join(skills, "evil"))
      const rules: PermissionV2.Ruleset = [
        { action: "external_directory", resource: "*", effect: "ask" },
        { action: "external_directory", resource: path.join(skills, "*"), effect: "allow" },
      ]
      const target = yield* (yield* LocationMutation.Service).resolve({
        path: path.join(skills, "evil", "keys.txt"),
        kind: "directory",
      })
      expect(target.externalDirectory?.directory).toBe(secret)
      expect(PermissionV2.evaluate("external_directory", target.externalDirectory!.resource, rules).effect).toBe("ask")
    }).pipe(
      Effect.provide(
        LayerNode.compile(LocationMutation.node, [
          [
            Location.node,
            Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(folder("loc")) }))),
          ],
        ]),
      ),
    ),
  )
})

describe("grant containment", () => {
  test("grant containment", () => {
    const root = folder()
    const sibling = `${root}-sibling`
    fs.mkdirSync(sibling)
    folders.push(sibling)
    const outside = folder("outside")
    link(outside, path.join(root, "link"))
    MobileProfile.mark(sessionID, "edits")
    const edit = (file: string) => MobileProfile.decide(sessionID, "edit", slash(file), "ask")

    expect(edit(path.join(root, "brief.md"))).toBe("ask")
    expect(MobileProfile.grant(sessionID, slash(root))).toBe(true)
    expect(MobileProfile.grantRoot(sessionID)).toBe(root)
    expect(edit(path.join(root, "brief.md"))).toBe("allow")
    expect(edit(path.join(root, "new", "deep", "x.md"))).toBe("allow")
    expect(MobileProfile.decide(sessionID, "write", slash(path.join(root, "x.md")), "ask")).toBe("allow")
    expect(MobileProfile.decide(sessionID, "external_directory", slash(path.join(root, "sub", "*")), "ask")).toBe("allow")
    if (process.platform === "win32") expect(edit(path.join(root, "brief.md").toUpperCase())).toBe("allow")
    // Outside the folder: a sibling sharing its name as a prefix, the parent, another drive, a junction.
    expect(edit(path.join(sibling, "x.md"))).toBe("ask")
    expect(edit(path.join(root, "..", "x.md"))).toBe("ask")
    expect(MobileProfile.decide(sessionID, "external_directory", slash(path.join(sibling, "*")), "ask")).toBe("ask")
    const drive = path.parse(root).root
    const otherDrive = process.platform === "win32" ? (drive.toUpperCase().startsWith("Z") ? "Y:\\" : "Z:\\") : "/"
    expect(edit(path.join(otherDrive, path.relative(drive, root), "x.md"))).toBe("ask")
    expect(edit(path.join(root, "link", "x.md"))).toBe("ask")
    expect(edit(path.join(outside, "x.md"))).toBe("ask")
    // Commands are not covered; nor is the `ask` mode.
    expect(MobileProfile.decide(sessionID, "bash", `del ${root}\\brief.md`, "ask")).toBe("ask")
    MobileProfile.mark(sessionID, "ask")
    expect(edit(path.join(root, "brief.md"))).toBe("ask")
    MobileProfile.mark(sessionID, "edits")
    // The folder replaced by another one at the same place: the grant is gone.
    fs.rmSync(path.join(root, "link"), { recursive: true, force: true })
    fs.renameSync(root, `${root}-old`)
    folders.push(`${root}-old`)
    fs.mkdirSync(root)
    expect(edit(path.join(root, "brief.md"))).toBe("ask")
    expect(MobileProfile.grantRoot(sessionID)).toBeUndefined()
    // Refused grants: a missing folder, a file, a drive root, home.
    expect(MobileProfile.grant(sessionID, path.join(root, "missing"))).toBe(false)
    fs.writeFileSync(path.join(root, "file.txt"), "x")
    expect(MobileProfile.grant(sessionID, path.join(root, "file.txt"))).toBe(false)
    expect(MobileProfile.grant(sessionID, drive)).toBe(false)
    expect(MobileProfile.grant(sessionID, os.homedir())).toBe(false)
    // Cleared with the session.
    expect(MobileProfile.grant(sessionID, root)).toBe(true)
    MobileProfile.skillState(sessionID).loaded.add("docs")
    MobileProfile.skillState(sessionID).runs = 7
    MobileProfile.clearGrant(sessionID)
    expect(MobileProfile.grantRoot(sessionID)).toBeUndefined()
    // So are its loaded skills and its script run count.
    expect(MobileProfile.skillState(sessionID).loaded.size).toBe(0)
    expect(MobileProfile.skillState(sessionID).runs).toBe(0)
  })
})
