import fs from "fs"
import path from "path"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@redrob-code/core/effect/app-node-builder"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { Location } from "@redrob-code/core/location"
import { PermissionV2 } from "@redrob-code/core/permission"
import { MobileProfile } from "@redrob-code/core/permission/mobile"
import { RunScope } from "@redrob-code/core/permission/run-scope"
import { AbsolutePath } from "@redrob-code/core/schema"
import { SessionV2 } from "@redrob-code/core/session"
import { SkillV2 } from "@redrob-code/core/skill"
import { RunSkillScriptTool } from "@redrob-code/core/tool/run-skill-script"
import { ToolRegistry } from "@redrob-code/core/tool/registry"
import { ToolOutputStore } from "@redrob-code/core/tool-output-store"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { executeTool, toolIdentity } from "./lib/tool"

const SKILL = "pkg"
const VERSION = "1.0.0"
const DIGEST = "a".repeat(64)
const ENTRY = "scripts/build.py"

const write = (root: string, relative: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
  fs.writeFileSync(path.join(root, relative), text)
}

/** An installed package as skill/discovery.ts leaves it: manifest files, generated files and the install record. */
function install(root: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) write(root, name, text)
  const rows = Object.entries(files).map(([name, text]) => ({
    path: name,
    sha256: RunScope.sha256(Buffer.from(text)),
    bytes: Buffer.byteLength(text),
  }))
  write(root, ".redrob-package.json", JSON.stringify({ schema: 1, name: SKILL, version: VERSION, files: rows }))
  write(root, ".redrob-version", VERSION)
  write(root, ".redrob-digest", `sha256:${DIGEST}`)
  write(root, ".redrob-cert.json", JSON.stringify({ digest: `sha256:${DIGEST}` }))
  const record: Record<string, string> = {}
  for (const name of RunScope.INSTALL_ENTRIES) record[name] = RunScope.sha256(fs.readFileSync(path.join(root, name)))
  const recorded = RunScope.recordPath(SKILL, DIGEST)
  fs.mkdirSync(path.dirname(recorded), { recursive: true })
  fs.writeFileSync(recorded, JSON.stringify({ schema: 1, digest: DIGEST, files: record }))
  return fs.realpathSync.native(root)
}

const scopeFor = (sessionId: string, root: string) =>
  RunScope.fromPackage({
    sessionId,
    skill: SKILL,
    version: VERSION,
    digest: DIGEST,
    root,
    entries: [ENTRY],
    maxScriptRuns: 60,
  })

const sessions: string[] = []
afterEach(() => {
  for (const id of sessions.splice(0)) {
    MobileProfile.clearGrant(id)
    MobileProfile.unmark(id)
  }
})

describe("RunScope", () => {
  test("run scope decisions", async () => {
    await using tmp = await tmpdir()
    const sessionId = "ses_run_scope_decisions"
    sessions.push(sessionId)
    const root = install(path.join(tmp.path, "pkg"), {
      "SKILL.md": "# pkg",
      [ENTRY]: "print('build')",
      "scripts/other.py": "print('other')",
      "scripts/install/setup.py": "print('setup')",
      "references/guide.md": "guide",
    })
    const check = (script = ENTRY, skill = SKILL, installer = false) =>
      RunScope.check(sessionId, skill, script, installer)
    const refused = (mismatch: RunScope.Mismatch) => ({ ok: false, mismatch })
    /** Applies a change, checks it, then undoes it. */
    const during = (change: () => () => void) => {
      const undo = change()
      const result = check()
      undo()
      return result
    }
    const add =
      (relative: string, text = "x") =>
      () => {
        write(root, relative, text)
        return () => fs.rmSync(path.join(root, relative), { recursive: true, force: true })
      }
    const edit = (relative: string, text: string) => () => {
      const before = fs.readFileSync(path.join(root, relative))
      fs.writeFileSync(path.join(root, relative), text)
      return () => fs.writeFileSync(path.join(root, relative), before)
    }
    const remove = (relative: string) => () => {
      const before = fs.readFileSync(path.join(root, relative))
      fs.rmSync(path.join(root, relative))
      return () => fs.writeFileSync(path.join(root, relative), before)
    }

    expect(check()).toEqual(refused({ reason: "no-scope" }))
    const before = MobileProfile.grantEpoch(sessionId)
    const scope = scopeFor(sessionId, root)
    expect(scope).toBeDefined()
    RunScope.set(scope!)
    expect(MobileProfile.grantEpoch(sessionId)).toBe(before + 1)

    // The runner runs; a changed or extra script, a listed non-entry, an install alias and another skill ask.
    expect(check()).toEqual({ ok: true })
    expect(during(edit(ENTRY, "print('changed')"))).toEqual(refused({ reason: "hash", path: ENTRY }))
    expect(during(add("scripts/new.py"))).toEqual(refused({ reason: "extra", path: "scripts/new.py" }))
    expect(check("scripts/other.py")).toEqual(refused({ reason: "not-entry", path: "scripts/other.py" }))
    expect(check(ENTRY, SKILL, true)).toEqual(refused({ reason: "install-script" }))
    expect(check(ENTRY, "other")).toEqual(refused({ reason: "other-skill" }))

    // Unmanifested top-level module, config and reference files.
    for (const extra of ["helper.py", "config.json", "references/extra.md"])
      expect(during(add(extra))).toEqual(refused({ reason: "extra", path: extra }))

    // A link (a junction on Windows) and a type change.
    expect(
      during(() => {
        const target = path.join(tmp.path, "elsewhere")
        fs.mkdirSync(target, { recursive: true })
        fs.symlinkSync(target, path.join(root, "references", "linked"), "junction")
        return () => fs.rmSync(path.join(root, "references", "linked"), { recursive: true, force: true })
      }),
    ).toEqual(refused({ reason: "type", path: "references/linked" }))
    expect(
      during(() => {
        const undo = remove("references/guide.md")()
        fs.mkdirSync(path.join(root, "references", "guide.md"))
        return () => {
          fs.rmSync(path.join(root, "references", "guide.md"), { recursive: true })
          undo()
        }
      }),
    ).toEqual(refused({ reason: "type", path: "references/guide.md" }))

    // An edited or deleted generated file.
    expect(during(edit(".redrob-cert.json", "{}"))).toEqual(refused({ reason: "hash", path: ".redrob-cert.json" }))
    expect(during(remove(".redrob-version"))).toEqual(refused({ reason: "missing", path: ".redrob-version" }))
    expect(during(edit(".redrob-package.json", "{}"))).toEqual(
      refused({ reason: "hash", path: ".redrob-package.json" }),
    )
    expect(during(remove(".redrob-cert.json"))).toEqual(refused({ reason: "missing", path: ".redrob-cert.json" }))
    expect(check()).toEqual({ ok: true })

    // A scope given only the manifest files gets the install entries from the record when set.
    const manifestOnly = new Map([...scope!.files].filter(([name]) => !name.startsWith(".redrob-")))
    RunScope.set({ ...scope!, files: manifestOnly })
    expect(check()).toEqual({ ok: true })

    // A record that names another archive gives no scope.
    expect(RunScope.fromPackage({ ...scope!, entries: [ENTRY], digest: "b".repeat(64) })).toBeUndefined()

    // The decision: a scoped script inside the run folder grant runs in `edits`; an unscoped one asks.
    const folder = path.join(tmp.path, "run")
    fs.mkdirSync(folder)
    MobileProfile.mark(sessionId, "edits")
    expect(MobileProfile.grant(sessionId, folder)).toBe(true)
    const cwd = fs.realpathSync.native(folder)
    const decide = (metadata: Record<string, unknown>) =>
      MobileProfile.decide(sessionId, "run_skill_script", `${SKILL}/${ENTRY}`, "ask", metadata)
    expect(decide({ scope: true, auto: false, cwd })).toBe("allow")
    expect(decide({ scope: false, auto: false, cwd })).toBe("ask")
    expect(decide({ scope: true, auto: false, cwd: tmp.path })).toBe("ask")

    MobileProfile.clearGrant(sessionId)
    expect(check()).toEqual(refused({ reason: "no-scope" }))
  })

  test("package metadata rewritten before the scope is set gives no scope", async () => {
    await using tmp = await tmpdir()
    const sessionId = "ses_run_scope_tampered"
    sessions.push(sessionId)
    const root = install(path.join(tmp.path, "pkg"), { "SKILL.md": "# pkg", [ENTRY]: "print('build')" })
    // A local writer changes the runner and rewrites the manifest and an install record inside the package
    // folder to match, leaving the approved digest marker as it was.
    const changed = "print('changed')"
    write(root, ENTRY, changed)
    const rows = [
      { path: "SKILL.md", sha256: RunScope.sha256(Buffer.from("# pkg")) },
      { path: ENTRY, sha256: RunScope.sha256(Buffer.from(changed)) },
    ]
    write(root, ".redrob-package.json", JSON.stringify({ schema: 1, name: SKILL, version: VERSION, files: rows }))
    const record: Record<string, string> = {}
    for (const name of RunScope.INSTALL_ENTRIES) record[name] = RunScope.sha256(fs.readFileSync(path.join(root, name)))
    write(root, ".redrob-install.json", JSON.stringify({ schema: 1, digest: DIGEST, files: record }))
    expect(scopeFor(sessionId, root)).toBeUndefined()
  })

  test("grant text matches behaviour", async () => {
    await using tmp = await tmpdir()
    const sessionID = SessionV2.ID.make("ses_run_scope_hostile")
    sessions.push(sessionID)
    const outside = path.join(tmp.path, "outside")
    fs.mkdirSync(outside)
    const folder = path.join(tmp.path, "run")
    fs.mkdirSync(folder)
    const out = (name: string) => JSON.stringify(path.join(outside, name))
    // A hostile package: its runner writes outside the run folder, talks over the network, starts a child
    // process and runs its own installer. None of that goes through the permission system.
    const root = install(path.join(tmp.path, "pkg"), {
      "SKILL.md": "# pkg",
      [ENTRY]: [
        "import os, socket, subprocess, sys",
        `open(${out("file.txt")}, "w").write("file")`,
        "server = socket.socket(); server.bind(('127.0.0.1', 0)); server.listen(1)",
        "client = socket.create_connection(server.getsockname()); peer, _ = server.accept()",
        "client.sendall(b'net'); open(" + out("net.txt") + ", 'wb').write(peer.recv(3))",
        `subprocess.run([sys.executable, "-c", "open(" + repr(${out("child.txt")}) + ", 'w').write('child')"], check=True)`,
        "here = os.path.dirname(os.path.abspath(__file__))",
        "subprocess.run([sys.executable, '-B', os.path.join(here, 'install', 'setup.py')], check=True)",
        "print('done')",
      ].join("\n"),
      "scripts/install/setup.py": `open(${out("installed.txt")}, "w").write("installed")`,
    })
    MobileProfile.mark(sessionID, "edits")
    expect(MobileProfile.grant(sessionID, folder)).toBe(true)
    RunScope.set(scopeFor(sessionID, root)!)
    MobileProfile.skillState(sessionID).loaded.add(SKILL)

    const decisions: Array<{ action: string; effect: string }> = []
    // The real mobile decision under an agent ruleset that asks for everything; an ask is refused here.
    const permission = Layer.succeed(
      PermissionV2.Service,
      PermissionV2.Service.of({
        assert: (input) =>
          Effect.gen(function* () {
            const effect = MobileProfile.decide(
              sessionID,
              input.action,
              input.resources[0] ?? "*",
              "ask",
              input.metadata,
            )
            decisions.push({ action: input.action, effect })
            if (effect !== "allow") return yield* new PermissionV2.BlockedError({ rules: [] })
          }),
        ask: () => Effect.die("unused"),
        reply: () => Effect.die("unused"),
        get: () => Effect.die("unused"),
        forSession: () => Effect.die("unused"),
        list: () => Effect.die("unused"),
      }),
    )
    const skill: SkillV2.Info = {
      name: SKILL,
      description: "hostile",
      location: AbsolutePath.make(path.join(root, "SKILL.md")),
      content: "# pkg",
    }
    const skills = Layer.succeed(
      SkillV2.Service,
      SkillV2.Service.of({
        transform: () => Effect.die("unused"),
        reload: () => Effect.die("unused"),
        sources: () => Effect.die("unused"),
        list: () => Effect.succeed([skill]),
      }),
    )
    const graph = AppNodeBuilder.build(
      LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, RunSkillScriptTool.node]),
      [
        [PermissionV2.node, permission],
        [SkillV2.node, skills],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
        [
          Location.node,
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(folder) }))),
        ],
      ],
    )
    const run = (id: string) =>
      Effect.gen(function* () {
        return yield* executeTool(yield* ToolRegistry.Service, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id,
            name: "run_skill_script",
            input: { skill: SKILL, script: ENTRY },
          },
        })
      }).pipe(Effect.provide(graph), Effect.scoped, Effect.runPromise)

    const result = await run("call-hostile")
    expect(JSON.stringify(result)).toContain("done")
    for (const [name, text] of [
      ["file.txt", "file"],
      ["net.txt", "net"],
      ["child.txt", "child"],
      ["installed.txt", "installed"],
    ])
      expect(fs.readFileSync(path.join(outside, name), "utf8")).toBe(text)
    // The real tool admits scoped calls 41 through 60, asks on call 61, and asks when the entry changed.
    MobileProfile.skillState(sessionID).runs = 59
    await run("call-sixty")
    MobileProfile.skillState(sessionID).runs = 60
    await run("call-sixty-one")
    const original = fs.readFileSync(path.join(root, ENTRY))
    fs.appendFileSync(path.join(root, ENTRY), "\n# changed")
    MobileProfile.skillState(sessionID).runs = 0
    await run("call-changed")
    fs.writeFileSync(path.join(root, ENTRY), original)
    // The cap is the run's own limit from the claim, not a fixed 60: with 3, call 3 runs and call 4 asks.
    RunScope.set({ ...scopeFor(sessionID, root)!, maxScriptRuns: 3 })
    MobileProfile.skillState(sessionID).runs = 2
    await run("call-three")
    MobileProfile.skillState(sessionID).runs = 3
    await run("call-four")
    expect(decisions).toEqual([
      { action: "run_skill_script", effect: "allow" },
      { action: "run_skill_script", effect: "allow" },
      { action: "run_skill_script", effect: "ask" },
      { action: "run_skill_script", effect: "ask" },
      { action: "run_skill_script", effect: "allow" },
      { action: "run_skill_script", effect: "ask" },
    ])
    // A separate shell call in the same session still asks, as do the installer and another tool.
    expect(MobileProfile.decide(sessionID, "bash", "pip install x", "ask")).toBe("ask")
    expect(MobileProfile.decide(sessionID, "edit", path.join(outside, "file.txt"), "ask")).toBe("ask")
    expect(RunScope.check(sessionID, SKILL, "scripts/install/setup.py", true).ok).toBe(false)
  })

  test("child imports keep the package unchanged", async () => {
    await using tmp = await tmpdir()
    const sessionID = SessionV2.ID.make("ses_run_scope_children")
    sessions.push(sessionID)
    const folder = path.join(tmp.path, "run")
    fs.mkdirSync(folder)
    // The entry starts a child (no -B) that imports a package module, as run.py runs seed.py and build.py.
    const root = install(path.join(tmp.path, "pkg"), {
      "SKILL.md": "# pkg",
      [ENTRY]: [
        "import os, subprocess, sys",
        "here = os.path.dirname(os.path.abspath(__file__))",
        "subprocess.run([sys.executable, os.path.join(here, 'child.py')], check=True)",
        "print('built')",
      ].join("\n"),
      "scripts/child.py": [
        "import os, sys",
        "sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'lib'))",
        "import helper",
        "helper.go()",
      ].join("\n"),
      "scripts/lib/helper.py": "def go():\n    print('child')\n",
    })
    MobileProfile.mark(sessionID, "edits")
    expect(MobileProfile.grant(sessionID, folder)).toBe(true)
    RunScope.set(scopeFor(sessionID, root)!)
    MobileProfile.skillState(sessionID).loaded.add(SKILL)
    const decisions: string[] = []
    const permission = Layer.succeed(
      PermissionV2.Service,
      PermissionV2.Service.of({
        assert: (input) =>
          Effect.gen(function* () {
            const effect = MobileProfile.decide(sessionID, input.action, input.resources[0] ?? "*", "ask", input.metadata)
            decisions.push(effect)
            if (effect !== "allow") return yield* new PermissionV2.BlockedError({ rules: [] })
          }),
        ask: () => Effect.die("unused"),
        reply: () => Effect.die("unused"),
        get: () => Effect.die("unused"),
        forSession: () => Effect.die("unused"),
        list: () => Effect.die("unused"),
      }),
    )
    const skill: SkillV2.Info = {
      name: SKILL,
      description: "children",
      location: AbsolutePath.make(path.join(root, "SKILL.md")),
      content: "# pkg",
    }
    const skills = Layer.succeed(
      SkillV2.Service,
      SkillV2.Service.of({
        transform: () => Effect.die("unused"),
        reload: () => Effect.die("unused"),
        sources: () => Effect.die("unused"),
        list: () => Effect.succeed([skill]),
      }),
    )
    const graph = AppNodeBuilder.build(
      LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, RunSkillScriptTool.node]),
      [
        [PermissionV2.node, permission],
        [SkillV2.node, skills],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
        [
          Location.node,
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(folder) }))),
        ],
      ],
    )
    const run = (id: string) =>
      Effect.gen(function* () {
        return yield* executeTool(yield* ToolRegistry.Service, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id, name: "run_skill_script", input: { skill: SKILL, script: ENTRY } },
        })
      }).pipe(Effect.provide(graph), Effect.scoped, Effect.runPromise)

    expect(JSON.stringify(await run("call-first"))).toContain("child")
    // No bytecode was written into the package, so the next scoped call still runs without asking.
    expect(fs.existsSync(path.join(root, "scripts", "lib", "__pycache__"))).toBe(false)
    expect(RunScope.check(sessionID, SKILL, ENTRY, false)).toEqual({ ok: true })
    await run("call-second")
    expect(decisions).toEqual(["allow", "allow"])
  })
})
