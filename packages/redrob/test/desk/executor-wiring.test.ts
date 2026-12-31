import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { RunScope } from "@redrob-code/core/permission/run-scope"
import { MobileProfile } from "@redrob-code/core/permission/mobile"
import { SkillActivation } from "@redrob-code/core/skill/activation"
import { ChatError } from "../../src/desk/auth"
import { ExecutorRunner, executorPath, type ExecutorDaemon, type InstalledPackage } from "../../src/desk/executor"
import { STOPPED_ANSWERING_TEXT, type Beat, type ClaimResult } from "../../src/desk/executor-contract"
import { settingsPath } from "../../src/desk/settings"

const quiet = { info: () => undefined, warn: () => undefined }
const RUN = "0b3c9f4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f"
const DIGEST = "b".repeat(64)
const NONCE = "n".repeat(43)
const SESSION = "ses_wired"
const sha = (text: string) => createHash("sha256").update(text).digest("hex")

const claimFor = (grantAccepted: boolean): ClaimResult => ({
  id: RUN,
  version: 1,
  status: "claimed",
  skill: { name: "kbd", version: "1.0.0", entry: "scripts/run.py", fingerprint: "0011aabb" },
  executorSecret: "s".repeat(43),
  requestText: "Make the brief",
  attachments: [],
  packageDigest: DIGEST,
  grantAccepted,
  effort: null,
  limits: { maxFiles: 12, maxFileBytes: 10485760, maxBytes: 62914560, maxScriptRuns: 60, lifetimeMinutes: 60 },
})

function fakeChat(grantAccepted: boolean, beats: (Beat | ChatError)[] = []) {
  const calls: string[] = []
  const chat = {
    executorClaim: async () => {
      calls.push("claim")
      return claimFor(grantAccepted)
    },
    executorInputUrl: async () => ({ url: "", expiresIn: 0 }),
    executorProgress: async (auth: { version: number }) => {
      const next = beats.shift()
      if (next instanceof ChatError) throw next
      return next ?? { status: "running" as const, version: auth.version, cancelRequested: false, leaseUntil: null }
    },
    executorUpload: async () => ({ attachmentId: "att", duplicate: false, version: 1 }),
    executorEvent: async (auth: { version: number }) => ({ duplicate: false, version: auth.version }),
    executorFinish: async () => {
      calls.push("finish")
    },
  }
  return { chat, calls }
}

/**
 * An engine that records every route. A session route builds the session's location, which registers the
 * skill tool's bridge there (as core tool/skill.ts does) when `bridge` is given.
 */
function fakeDaemon(calls: string[], bridge?: SkillActivation.Bridge) {
  let folder = ""
  const daemon: ExecutorDaemon = {
    raw: (async (method: string, p: string) => {
      calls.push(`${method} ${p.split("?")[0]}`)
      if (method === "POST" && p.startsWith("/session?directory=")) {
        folder = decodeURIComponent(p.slice("/session?directory=".length))
        return { status: 200, body: { id: SESSION } }
      }
      if (p === `/api/session/${SESSION}` && bridge) cleanups.push(SkillActivation.register(folder, bridge))
      if (p === "/api/session/active") return { status: 200, body: { data: {} } }
      if (p.endsWith("/context")) return { status: 200, body: { data: [] } }
      return { status: 200, body: true }
    }) as ExecutorDaemon["raw"],
  }
  return daemon
}

const cleanups: (() => void)[] = []
let dirs: string[] = []
const temp = async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "exec-wire-")))
  dirs.push(dir)
  return dir
}

/** An installed archive package as skill/discovery.ts leaves it, with its install record. */
async function installPackage(): Promise<InstalledPackage> {
  const root = await temp()
  const runner = "print('hi')\n"
  const manifest = JSON.stringify({
    name: "kbd",
    version: "1.0.0",
    files: [
      { path: "SKILL.md", sha256: sha("# kbd\n") },
      { path: "scripts/run.py", sha256: sha(runner) },
    ],
  })
  await mkdir(path.join(root, "scripts"))
  await writeFile(path.join(root, "SKILL.md"), "# kbd\n")
  await writeFile(path.join(root, "scripts", "run.py"), runner)
  await writeFile(path.join(root, ".redrob-package.json"), manifest)
  await writeFile(path.join(root, ".redrob-version"), "1.0.0")
  await writeFile(path.join(root, ".redrob-digest"), `sha256:${DIGEST}`)
  const record = { ".redrob-package.json": sha(manifest), ".redrob-version": sha("1.0.0") }
  await mkdir(path.dirname(RunScope.recordPath("kbd", DIGEST)), { recursive: true })
  await writeFile(RunScope.recordPath("kbd", DIGEST), JSON.stringify({ schema: 1, digest: DIGEST, files: record }))
  return { root, digest: DIGEST, version: "1.0.0" }
}

async function runOnce(r: ExecutorRunner) {
  await r.wake({ v: 1, runId: RUN, nonce: NONCE, skill: "kbd", digest: DIGEST })
  await Promise.all([...r.running])
}

const options = async (extra: ConstructorParameters<typeof ExecutorRunner>[3] = {}) => {
  const root = await temp()
  return { pollMs: 1, beatMs: 60_000, interruptWaitMs: 50, runRoot: async () => root, ...extra }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  MobileProfile.clearGrant(SESSION)
  await rm(executorPath(), { force: true })
  await rm(settingsPath(), { force: true })
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  dirs = []
})

describe("desk executor wiring", () => {
  test("run scope is built from the installed package", async () => {
    const pkg = await installPackage()
    const seen: (RunScope.Scope | undefined)[] = []
    const { chat } = fakeChat(true)
    const r = new ExecutorRunner(
      chat,
      fakeDaemon([]),
      quiet,
      await options({
        installed: async () => pkg,
        preload: async (_folder, sessionId) => (seen.push(RunScope.get(sessionId)), false),
      }),
    )
    await runOnce(r)
    const scope = seen[0]!
    expect(scope).toBeDefined()
    expect([...scope.entries]).toEqual([RunScope.key("scripts/run.py")])
    expect(scope.maxScriptRuns).toBe(60)
    // Manifest files plus the install-time entries and the digest file; the record lives outside the package.
    expect([...scope.files.keys()].sort()).toEqual(
      [
        ".redrob-digest",
        ".redrob-package.json",
        ".redrob-version",
        "SKILL.md",
        "scripts/run.py",
      ]
        .map((name) => RunScope.key(name))
        .sort(),
    )
    expect(RunScope.check(SESSION, "kbd", "scripts/run.py", false)).toEqual({ ok: true })

    // An install record that does not fit the manifest: no scope, so every package script asks.
    MobileProfile.clearGrant(SESSION)
    await writeFile(path.join(pkg.root, ".redrob-package.json"), "{}")
    seen.length = 0
    await runOnce(r)
    expect(seen).toEqual([undefined])
  })

  test("skill preload in the session's location", async () => {
    const calls: string[] = []
    const preloads: { sessionID: string; name: string }[] = []
    const bridge: SkillActivation.Bridge = {
      preload: async (input) => (preloads.push(input), true),
      note: async () => undefined,
    }
    const pkg = await installPackage()
    const r = new ExecutorRunner(
      fakeChat(false).chat,
      fakeDaemon(calls, bridge),
      quiet,
      await options({ installed: async () => pkg }),
    )
    await runOnce(r)
    expect(preloads).toEqual([{ sessionID: SESSION, name: "kbd" }])
    // The location is built (a session route) before the preload, and the prompt follows it.
    const at = (call: string) => calls.indexOf(call)
    expect(at(`GET /api/session/${SESSION}`)).toBeGreaterThan(at("POST /session"))
    expect(at(`POST /api/session/${SESSION}/prompt`)).toBeGreaterThan(at(`GET /api/session/${SESSION}`))

    // No skill tool in that location (preload false): the prompt still goes, the model loads the skill itself.
    const plain: string[] = []
    await runOnce(
      new ExecutorRunner(fakeChat(false).chat, fakeDaemon(plain), quiet, await options({ installed: async () => pkg })),
    )
    expect(plain).toContain(`POST /api/session/${SESSION}/prompt`)
  })

  test("401 writes the local line into the PC session", async () => {
    const notes: { sessionID: string; text: string }[] = []
    const bridge: SkillActivation.Bridge = {
      preload: async () => false,
      note: async (input) => void notes.push(input),
    }
    const pkg = await installPackage()
    const { chat, calls } = fakeChat(false, [new ChatError(401, "run key")])
    const r = new ExecutorRunner(chat, fakeDaemon([], bridge), quiet, await options({ installed: async () => pkg }))
    await runOnce(r)
    expect(notes).toEqual([{ sessionID: SESSION, text: STOPPED_ANSWERING_TEXT }])
    expect(calls).toEqual(["claim"])
  })

  test("a wake for a digest not installed re-pulls once, then claims or drops", async () => {
    const pkg = await installPackage()
    const old: InstalledPackage = { ...pkg, digest: "c".repeat(64) }

    // Default refresh over existing routes: the desk folder's instance is disposed and listed again.
    let current = old
    const calls: string[] = []
    const daemon = fakeDaemon(calls)
    const pulled: ExecutorDaemon = {
      raw: (async (method: string, p: string, body?: unknown) => {
        if (p.startsWith("/skill?")) current = pkg
        return daemon.raw(method as "GET", p, body)
      }) as ExecutorDaemon["raw"],
    }
    const server = fakeChat(false)
    await runOnce(new ExecutorRunner(server.chat, pulled, quiet, await options({ installed: async () => current })))
    expect(calls.slice(0, 2)).toEqual(["POST /instance/dispose", "GET /skill"])
    expect(server.calls[0]).toBe("claim")

    // Still not installed after the one re-pull: no claim, the wake stays dropped for the API to re-issue.
    let refreshes = 0
    const dropped = fakeChat(false)
    await runOnce(
      new ExecutorRunner(
        dropped.chat,
        fakeDaemon([]),
        quiet,
        await options({ installed: async () => old, refresh: async () => void refreshes++ }),
      ),
    )
    expect(refreshes).toBe(1)
    expect(dropped.calls).toEqual([])
  })
})
