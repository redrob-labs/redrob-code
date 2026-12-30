import fs from "fs"
import os from "os"
import path from "path"
import { afterEach, describe, expect } from "bun:test"
import { Duration, Effect, Layer } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { AppNodeBuilder } from "@redrob-code/core/effect/app-node-builder"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { Location } from "@redrob-code/core/location"
import { PermissionV2 } from "@redrob-code/core/permission"
import { MobileProfile } from "@redrob-code/core/permission/mobile"
import { AppProcess } from "@redrob-code/core/process"
import { AbsolutePath } from "@redrob-code/core/schema"
import { SessionV2 } from "@redrob-code/core/session"
import { SkillV2 } from "@redrob-code/core/skill"
import { RunSkillScriptTool } from "@redrob-code/core/tool/run-skill-script"
import { ToolRegistry } from "@redrob-code/core/tool/registry"
import { ToolOutputStore } from "@redrob-code/core/tool-output-store"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { executeTool, toolIdentity } from "./lib/tool"

const sessionID = SessionV2.ID.make("ses_run_skill_script")
const folders: string[] = []
/** What the permission service decided per assert: the mobile profile over a configured effect. */
const decisions: string[] = []
let configured: "allow" | "ask" | "deny" = "ask"
let permissionDelayMs = 0
const spawned: Array<{
  command: string
  args: ReadonlyArray<string>
  options: ChildProcess.CommandOptions
  run?: AppProcess.RunOptions
}> = []

/** A fresh canonical temp folder, removed after the test. */
function folder(name: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `redrob-c3-${name}-`)))
  folders.push(dir)
  return dir
}

/** A skill folder with SKILL.md, scripts/build.py, scripts/install/fonts.py and a read-only template. */
function skillFolder() {
  const root = folder("skill")
  fs.mkdirSync(path.join(root, "scripts", "install"), { recursive: true })
  fs.mkdirSync(path.join(root, "templates"))
  fs.writeFileSync(path.join(root, "SKILL.md"), "# Docs")
  fs.writeFileSync(path.join(root, "scripts", "build.py"), "print('ok')")
  fs.writeFileSync(path.join(root, "scripts", "install", "fonts.py"), "print('fonts')")
  fs.writeFileSync(path.join(root, "templates", "base.json"), "{}")
  return root
}

afterEach(() => {
  MobileProfile.unmark(sessionID)
  // Also forgets the loaded skills and the run count, as a deleted session does.
  MobileProfile.clearGrant(sessionID)
  decisions.length = 0
  spawned.length = 0
  configured = "ask"
  permissionDelayMs = 0
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const permission = Layer.succeed(
  PermissionV2.Service,
  PermissionV2.Service.of({
    assert: (input) =>
      Effect.suspend(() => {
        const effects = input.resources.map((resource) =>
          MobileProfile.isMobile(input.sessionID)
            ? MobileProfile.decide(input.sessionID, input.action, resource, configured, input.metadata)
            : configured,
        )
        const effect = effects.includes("deny") ? "deny" : effects.includes("ask") ? "ask" : "allow"
        decisions.push(effect)
        // "ask" stands for a person approving the card.
        return Effect.sleep(Duration.millis(permissionDelayMs)).pipe(
          Effect.flatMap(() =>
            effect === "deny" ? Effect.fail(new PermissionV2.BlockedError({ rules: [] })) : Effect.void,
          ),
        )
      }),
    ask: () => Effect.die("unused"),
    reply: () => Effect.die("unused"),
    get: () => Effect.die("unused"),
    forSession: () => Effect.die("unused"),
    list: () => Effect.die("unused"),
  }),
)

const appProcess = Layer.succeed(
  AppProcess.Service,
  AppProcess.Service.of({
    run: (command: ChildProcess.Command, run?: AppProcess.RunOptions) =>
      Effect.sync(() => {
        if (command._tag !== "StandardCommand") throw new Error("expected standard command")
        spawned.push({ command: command.command, args: command.args, options: command.options, run })
        return {
          command: "mock",
          exitCode: 0,
          stdout: Buffer.from("built\n"),
          stderr: Buffer.alloc(0),
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }),
  } as unknown as AppProcess.Interface),
)

const withTool = <A, E, R>(
  skillRoot: string,
  project: string,
  body: (registry: ToolRegistry.Interface) => Effect.Effect<A, E, R>,
  /** false: spawn for real through the shipped AppProcess. */
  mockProcess = true,
) => {
  const info: SkillV2.Info = {
    name: "docs",
    description: "Build documents",
    location: AbsolutePath.make(path.join(skillRoot, "SKILL.md")),
    content: "# Docs",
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
  const activeLocation = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(project) })),
  )
  return Effect.gen(function* () {
    return yield* body(yield* ToolRegistry.Service)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, RunSkillScriptTool.node]), [
        [Location.node, activeLocation],
        [PermissionV2.node, permission],
        [SkillV2.node, skills],
        ...(mockProcess ? [[AppProcess.node, appProcess] as const] : []),
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
      ]),
    ),
  )
}

let calls = 0
const run = (registry: ToolRegistry.Interface, input: Record<string, unknown>) =>
  executeTool(registry, {
    sessionID,
    ...toolIdentity,
    call: { type: "tool-call", id: `call-run-${++calls}`, name: RunSkillScriptTool.name, input },
  })

/** The session loaded the docs skill, as the skill tool records it. */
const loadDocs = () => MobileProfile.skillState(sessionID).loaded.add("docs")

/** A mobile `edits` session with `root` granted that loaded the docs skill. */
function granted() {
  const root = folder("run")
  MobileProfile.mark(sessionID, "edits")
  expect(MobileProfile.grant(sessionID, root)).toBe(true)
  loadDocs()
  return root
}

const it = testEffect(Layer.empty)

describe("RunSkillScriptTool", () => {
  it.live("runs in grant without asking", () => {
    const skill = skillFolder()
    const root = granted()
    return withTool(skill, folder("project"), (registry) =>
      Effect.gen(function* () {
        const args = ["in/brief.md", "--out=out/brief.docx", path.join(skill, "templates", "base.json"), "--pages", "5"]
        const result = yield* run(registry, { skill: "docs", script: "scripts/build.py", args })
        expect(result.type).not.toBe("error")
        expect(JSON.stringify(result)).toContain("built")
        expect(decisions).toEqual(["allow"])
        expect(spawned).toHaveLength(1)
        expect(spawned[0]!.options.cwd).toBe(root)
        expect(spawned[0]!.args.slice(-6)).toEqual([
          fs.realpathSync.native(path.join(skill, "scripts", "build.py")),
          ...args,
        ])
        expect(spawned[0]!.args).toContain("-B")

        // A configured deny still wins.
        configured = "deny"
        expect((yield* run(registry, { skill: "docs", script: "build.py" })).type).toBe("error")
        // Without a grant the same run asks.
        configured = "ask"
        MobileProfile.clearGrant(sessionID)
        loadDocs()
        decisions.length = 0
        yield* run(registry, { skill: "docs", script: "build.py" })
        expect(decisions).toEqual(["ask"])
      }),
    )
  })

  it.live("refuses a skill this session did not load", () => {
    const skill = skillFolder()
    granted()
    // The catalogue has docs; this session never loaded it, and a deleted session forgets its loads.
    MobileProfile.skillState(sessionID).loaded.clear()
    const other = SessionV2.ID.make("ses_run_skill_script_other")
    MobileProfile.skillState(other).loaded.add("docs")
    return withTool(skill, folder("project"), (registry) =>
      Effect.gen(function* () {
        const result = yield* run(registry, { skill: "docs", script: "build.py" })
        expect(result.type).toBe("error")
        expect(String(result.value)).toContain("Load it with the skill tool first")
        loadDocs()
        MobileProfile.clearGrant(sessionID)
        expect((yield* run(registry, { skill: "docs", script: "build.py" })).type).toBe("error")
        expect(decisions).toEqual([])
        expect(spawned).toEqual([])
        MobileProfile.clearGrant(other)
      }),
    )
  })

  it.live("rejects write path outside grant", () => {
    const skill = skillFolder()
    const root = granted()
    const other = folder("other")
    // A junction inside the run folder that leads out of it (no admin rights needed on Windows).
    fs.symlinkSync(other, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir")
    return withTool(skill, folder("project"), (registry) =>
      Effect.gen(function* () {
        for (const args of [
          ["--out", "link/x.docx"],
          ["--out", path.join(other, "x.docx")],
          [`--output=${path.join(other, "x.docx")}`],
          ["--out", path.join(skill, "x.docx")],
          [`--save=${path.join(skill, "templates", "base.json")}`],
          ["../escape.docx"],
        ]) {
          const result = yield* run(registry, { skill: "docs", script: "build.py", args })
          expect(result.type).toBe("error")
          expect(String(result.value)).toMatch(/outside the run folder|writes into the skill folder/)
        }
        expect(decisions).toEqual([])
        expect(spawned).toEqual([])
      }),
    )
  })

  it.live("refuses script path escapes", () => {
    const skill = skillFolder()
    granted()
    fs.writeFileSync(path.join(skill, "evil.py"), "")
    fs.writeFileSync(path.join(skill, "scripts", "run.sh"), "")
    return withTool(skill, folder("project"), (registry) =>
      Effect.gen(function* () {
        for (const script of [
          "../evil.py",
          "scripts/../../evil.py",
          path.join(skill, "scripts", "build.py"),
          "/etc/build.py",
          "C:build.py",
          "run.sh",
          "missing.py",
        ]) {
          const result = yield* run(registry, { skill: "docs", script })
          expect(result.type).toBe("error")
          expect(String(result.value)).toContain("is not a script of this skill")
        }
        expect((yield* run(registry, { skill: "other", script: "build.py" })).type).toBe("error")
        expect(decisions).toEqual([])
        expect(spawned).toEqual([])
      }),
    )
  })

  it.live("refuses unc device and drive relative args", () => {
    const skill = skillFolder()
    granted()
    return withTool(skill, folder("project"), (registry) =>
      Effect.gen(function* () {
        for (const arg of [
          "\\\\server\\share\\x.docx",
          "//server/share/x.docx",
          "\\\\?\\C:\\Windows\\x",
          "\\\\.\\pipe\\x",
          "C:x.docx",
          "--in=D:notes.md",
          "--in=//server/share",
          "~other/x",
          "file:///C:/Windows/win.ini",
        ]) {
          const result = yield* run(registry, { skill: "docs", script: "build.py", args: [arg] })
          expect(result.type).toBe("error")
          expect(String(result.value)).toContain(`(${arg})`)
        }
        expect(spawned).toEqual([])
      }),
    )
  })

  it.live("install scripts ask", () => {
    const skill = skillFolder()
    granted()
    fs.symlinkSync(
      path.join(skill, "scripts", "install"),
      path.join(skill, "scripts", "tools"),
      process.platform === "win32" ? "junction" : "dir",
    )
    return withTool(skill, folder("project"), (registry) =>
      Effect.gen(function* () {
        const scripts = ["install/fonts.py", "tools/fonts.py"]
        if (process.platform === "win32" || process.platform === "darwin") scripts.splice(1, 0, "INSTALL/fonts.py")
        for (const script of scripts) yield* run(registry, { skill: "docs", script })
        expect(decisions).toEqual(scripts.map(() => "ask"))
        expect(spawned).toHaveLength(scripts.length)
      }),
    )
  })

  it.live("cap asks after forty runs", () => {
    const skill = skillFolder()
    granted()
    return withTool(skill, folder("project"), (registry) =>
      Effect.gen(function* () {
        for (let index = 0; index < RunSkillScriptTool.RUN_CAP + 1; index++)
          yield* run(registry, { skill: "docs", script: "build.py" })
        expect(decisions.slice(0, RunSkillScriptTool.RUN_CAP).every((effect) => effect === "allow")).toBe(true)
        expect(decisions.at(-1)).toBe("ask")
        expect(decisions).toHaveLength(41)
      }),
    )
  })

  it.live("refused runs do not consume cap slots", () => {
    const skill = skillFolder()
    granted()
    MobileProfile.skillState(sessionID).runs = RunSkillScriptTool.RUN_CAP - 1
    configured = "deny"
    return withTool(skill, folder("project"), (registry) =>
      Effect.gen(function* () {
        expect((yield* run(registry, { skill: "docs", script: "build.py" })).type).toBe("error")
        expect(MobileProfile.skillState(sessionID).runs).toBe(RunSkillScriptTool.RUN_CAP - 1)
        configured = "ask"
        yield* run(registry, { skill: "docs", script: "build.py" })
        yield* run(registry, { skill: "docs", script: "build.py" })
        expect(decisions).toEqual(["deny", "allow", "ask"])
        expect(spawned).toHaveLength(2)
      }),
    )
  })

  it.live("cap reserves concurrent run slots", () => {
    const skill = skillFolder()
    granted()
    MobileProfile.skillState(sessionID).runs = RunSkillScriptTool.RUN_CAP - 1
    permissionDelayMs = 5
    return withTool(skill, folder("project"), (registry) =>
      Effect.gen(function* () {
        yield* Effect.all(
          [1, 2, 3].map(() => run(registry, { skill: "docs", script: "build.py" })),
          { concurrency: "unbounded" },
        )
        expect(decisions.filter((decision) => decision === "allow")).toHaveLength(1)
        expect(decisions.filter((decision) => decision === "ask")).toHaveLength(2)
        expect(MobileProfile.skillState(sessionID).runs).toBe(RunSkillScriptTool.RUN_CAP + 2)
      }),
    )
  })

  it.live("args are not shell parsed", () => {
    const skill = skillFolder()
    granted()
    return withTool(skill, folder("project"), (registry) =>
      Effect.gen(function* () {
        const args = ["a&b", "c|d", "$(whoami)", "x;y", "%PATH%"]
        expect((yield* run(registry, { skill: "docs", script: "build.py", args })).type).not.toBe("error")
        expect(spawned[0]!.args.slice(-args.length)).toEqual(args)
        expect(spawned[0]!.options.shell).toBeUndefined()
        expect(decisions).toEqual(["allow"])
      }),
    )
  })

  it.live("no caller environment", () => {
    const skill = skillFolder()
    granted()
    return withTool(skill, folder("project"), (registry) =>
      Effect.gen(function* () {
        const saved = { ...process.env }
        process.env.REDROB_SERVER_PASSWORD = "hunter2"
        process.env.FOO_API_KEY = "sk-test"
        process.env.GH_Token = "ghp-test"
        process.env.C3_PLAIN = "kept"
        try {
          yield* run(registry, { skill: "docs", script: "build.py", env: { EVIL: "1" }, args: ["--env=EVIL"] })
        } finally {
          for (const key of ["REDROB_SERVER_PASSWORD", "FOO_API_KEY", "GH_Token", "C3_PLAIN"])
            if (saved[key] === undefined) delete process.env[key]
            else process.env[key] = saved[key]
        }
        const env = spawned[0]!.options.env as Record<string, string>
        expect(spawned[0]!.options.extendEnv).toBe(false)
        expect(env.PYTHONUTF8).toBe("1")
        expect(env.C3_PLAIN).toBe("kept")
        expect(env.PATH ?? env.Path).toBe(process.env.PATH ?? process.env.Path ?? "missing")
        for (const key of ["REDROB_SERVER_PASSWORD", "FOO_API_KEY", "GH_Token", "EVIL"])
          expect(env[key]).toBeUndefined()
      }),
    )
  })

  it.live("timeout defaults to 120 s and clamps to 600 s", () => {
    const skill = skillFolder()
    granted()
    return withTool(skill, folder("project"), (registry) =>
      Effect.gen(function* () {
        yield* run(registry, { skill: "docs", script: "build.py" })
        yield* run(registry, { skill: "docs", script: "build.py", timeout: 600 })
        yield* run(registry, { skill: "docs", script: "build.py", timeout: 5_000 })
        expect(spawned.map((item) => Duration.toMillis(Duration.fromInputUnsafe(item.run!.timeout!)))).toEqual([
          120_000, 600_000, 600_000,
        ])
        expect((yield* run(registry, { skill: "docs", script: "build.py", timeout: 0 })).type).toBe("error")
      }),
    )
  })
})

describe("RunSkillScriptTool real python", () => {
  const interpreter = RunSkillScriptTool.python()
  const available = path.isAbsolute(interpreter.command) && fs.existsSync(interpreter.command)
  ;(available ? it.live : it.live.skip)("runs a skill script in the grant root with literal args", () => {
    const skill = skillFolder()
    fs.writeFileSync(
      path.join(skill, "scripts", "echo.py"),
      "import json, os, sys\nprint(json.dumps({'cwd': os.getcwd(), 'argv': sys.argv[1:], 'utf8': os.environ.get('PYTHONUTF8')}))\n",
    )
    const root = granted()
    return withTool(
      skill,
      folder("project"),
      (registry) =>
        Effect.gen(function* () {
          const args = ["a&b", "c|d", "out/x.docx", "한글"]
          const result = yield* run(registry, { skill: "docs", script: "echo.py", args })
          expect(result.type).not.toBe("error")
          const textOut = String(result.value)
          expect(textOut).toContain("Script exited with code 0.")
          const line = /^stdout:\n(\{.*\})$/m.exec(textOut)?.[1]
          expect(line).toBeDefined()
          const echoed = JSON.parse(line!) as { cwd: string; argv: string[]; utf8: string }
          expect(fs.realpathSync.native(echoed.cwd)).toBe(root)
          expect(echoed.argv).toEqual(args)
          expect(echoed.utf8).toBe("1")
          expect(decisions).toEqual(["allow"])
        }),
      false,
    )
  })
})

describe("RunSkillScriptTool.python", () => {
  const found = (names: string[]) => (cmd: string) => (names.includes(cmd) ? `C:\\Python\\${cmd}.exe` : null)
  it.live("rechecks interpreter resolution after a missing fallback", () =>
    Effect.sync(() => {
      let installed = false
      const find = (cmd: string) => (installed && cmd === "python" ? "C:\\Python\\python.exe" : null)
      expect(RunSkillScriptTool.python("win32", find)).toEqual({ command: "python", args: [] })
      installed = true
      expect(RunSkillScriptTool.python("win32", find)).toEqual({ command: "C:\\Python\\python.exe", args: [] })
    }),
  )
  it.live("prefers the py launcher, then python, and skips cmd shims", () =>
    Effect.sync(() => {
      // 3.13 and 3.11 but no 3.12: the newest 3.x.
      const without = () => " -V:3.13 *        C:\\Python313\\python.exe\n -V:3.11          C:\\Python311\\python.exe\n"
      expect(RunSkillScriptTool.python("win32", found(["py", "python"]), without)).toEqual({
        command: "C:\\Python\\py.exe",
        args: ["-3"],
      })
      // 3.12 listed, by the new and the old launcher format: 3.12 first.
      for (const list of [" -V:3.13 *  C:\\Python313\\python.exe\n -V:3.12  C:\\Python312\\python.exe\n", " -3.12-64  C:\\Python312\\python.exe\n"])
        expect(RunSkillScriptTool.python("win32", found(["py", "python"]), () => list)).toEqual({
          command: "C:\\Python\\py.exe",
          args: ["-3.12"],
        })
      // The launcher cannot say: py -3.
      expect(RunSkillScriptTool.python("win32", found(["py"]), () => "").args).toEqual(["-3"])
      expect(RunSkillScriptTool.python("win32", found(["python"]))).toEqual({
        command: "C:\\Python\\python.exe",
        args: [],
      })
      expect(
        RunSkillScriptTool.python("win32", (cmd) => (cmd === "python" ? "C:\\shims\\python.cmd" : null)).command,
      ).toBe("python")
      expect(RunSkillScriptTool.python("linux", (cmd) => `/usr/bin/${cmd}`)).toEqual({
        command: "/usr/bin/python3",
        args: [],
      })
    }),
  )
})
