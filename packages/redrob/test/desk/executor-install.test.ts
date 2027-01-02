import { afterEach, describe, expect, test } from "bun:test"
import { prompt, type InstalledPackage } from "../../src/desk/executor"
import { PACKAGE_UNAVAILABLE_TEXT, PREVIOUS_VERSION_RUNNING_TEXT } from "../../src/desk/executor-contract"
import { machine } from "../../src/desk/settings"
import {
  DIGEST,
  OTHER,
  RUN,
  RUN2,
  claim,
  cleanup,
  fakeChat,
  fakeDaemon,
  installed,
  journal,
  runner,
  wakeAndSettle,
} from "./executor-fake"

/** PROGRAM-v6 H1 items 1-3 and the prompt line, executor side. */

let root = ""
afterEach(() => cleanup(root))

describe("executor install at wake (PROGRAM-v6 H1)", () => {
  test("a missing digest is installed once by name and digest, then the run goes", async () => {
    await machine()
    const server = fakeChat()
    const { daemon, session } = fakeDaemon(server.calls, async () => undefined)
    let pkg: InstalledPackage | undefined
    const asked: [string, string][] = []
    const made = await runner(server.chat, daemon, {
      pkg: () => pkg,
      install: async (skill, digest) => {
        asked.push([skill, digest])
        pkg = installed
      },
    })
    root = made.root
    await wakeAndSettle(made.r)
    expect(asked).toEqual([["kbd", DIGEST]])
    expect(server.calls.slice(0, 2)).toEqual(["claim", "create"])
    expect(server.finishes[0]).toMatchObject({ status: "done" })
    expect(session.prompts).toHaveLength(1)
  })

  test("a matching install asks for no install", async () => {
    await machine()
    const server = fakeChat()
    const { daemon } = fakeDaemon(server.calls, async () => undefined)
    let installs = 0
    const made = await runner(server.chat, daemon, { install: async () => void installs++ })
    root = made.root
    await wakeAndSettle(made.r)
    expect(installs).toBe(0)
    expect(server.finishes[0]).toMatchObject({ status: "done" })
  })

  test("still missing after the install: claimed and failed as package_unavailable, nothing run", async () => {
    await machine()
    const server = fakeChat()
    const { daemon, session } = fakeDaemon(server.calls, async () => undefined)
    const made = await runner(server.chat, daemon, { pkg: () => ({ ...installed, digest: OTHER }) })
    root = made.root
    await wakeAndSettle(made.r)
    expect(server.calls).toEqual(["claim", "finish failed"])
    expect(server.finishes).toEqual([{ completionVersion: 1, status: "failed", error: PACKAGE_UNAVAILABLE_TEXT }])
    expect(session.prompts).toEqual([])
    expect((await journal()).runs).toEqual({})
  })

  test("a newer digest while an old run of the skill is active fails at once; nothing is installed", async () => {
    await machine()
    const server = fakeChat((id) => (id === RUN2 ? { ...claim, id, packageDigest: OTHER } : claim))
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const { daemon, session } = fakeDaemon(server.calls, () => held)
    let installs = 0
    const made = await runner(server.chat, daemon, { install: async () => void installs++ })
    root = made.root
    await made.r.wake({ v: 1, runId: RUN, nonce: "n".repeat(43), skill: "kbd", digest: DIGEST })
    expect(made.r.running.size).toBe(1)
    // The newer version arrives while the first run is going.
    await made.r.wake({ v: 1, runId: RUN2, nonce: "m".repeat(43), skill: "kbd", digest: OTHER })
    expect(installs).toBe(0)
    expect(server.finishes).toEqual([
      { completionVersion: 1, status: "failed", error: PREVIOUS_VERSION_RUNNING_TEXT },
    ])
    expect(server.claims.map((c) => c.packageDigest)).toEqual([DIGEST, OTHER])
    release()
    await Promise.all([...made.r.running])
    expect(server.finishes[1]).toMatchObject({ status: "done" })
    expect(session.prompts).toHaveLength(1)
    // The skill is free again: the newer digest now installs and runs.
    await wakeAndSettle(made.r, OTHER, "2d5eb16a-3c4d-4e5f-a0b1-2c3d4e5f6071")
    expect(installs).toBe(1)
  })

  test("a newer digest while the old run's claim is still in flight fails at once; nothing is installed", async () => {
    await machine()
    const server = fakeChat((id) => (id === RUN2 ? { ...claim, id, packageDigest: OTHER } : claim))
    let reached!: () => void
    const claiming = new Promise<void>((resolve) => (reached = resolve))
    let answer!: () => void
    const answered = new Promise<void>((resolve) => (answer = resolve))
    const executorClaim = server.chat.executorClaim
    server.chat.executorClaim = async (id, body) => {
      if (id === RUN) {
        reached()
        await answered
      }
      return executorClaim(id, body)
    }
    const { daemon, session } = fakeDaemon(server.calls, async () => undefined)
    let installs = 0
    const made = await runner(server.chat, daemon, { install: async () => void installs++ })
    root = made.root
    const first = made.r.wake({ v: 1, runId: RUN, nonce: "n".repeat(43), skill: "kbd", digest: DIGEST })
    await claiming
    // The newer version arrives before the old run's claim has answered.
    await made.r.wake({ v: 1, runId: RUN2, nonce: "m".repeat(43), skill: "kbd", digest: OTHER })
    expect(installs).toBe(0)
    expect(server.finishes).toEqual([
      { completionVersion: 1, status: "failed", error: PREVIOUS_VERSION_RUNNING_TEXT },
    ])
    answer()
    await first
    await Promise.all([...made.r.running])
    expect(server.finishes[1]).toMatchObject({ status: "done" })
    expect(session.prompts).toHaveLength(1)
    expect(installs).toBe(0)
  })

  test("a second wake of the same digest while a run is active is not refused", async () => {
    await machine()
    const server = fakeChat((id) => ({ ...claim, id }))
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const { daemon } = fakeDaemon(server.calls, () => held)
    const made = await runner(server.chat, daemon)
    root = made.root
    await made.r.wake({ v: 1, runId: RUN, nonce: "n".repeat(43), skill: "kbd", digest: DIGEST })
    await made.r.wake({ v: 1, runId: RUN2, nonce: "m".repeat(43), skill: "kbd", digest: DIGEST })
    expect(made.r.running.size).toBe(2)
    expect(server.finishes).toEqual([])
    release()
    await Promise.all([...made.r.running])
    expect(server.finishes.map((f) => f.status)).toEqual(["done", "done"])
  })

  test("an unavailable package holds the skill only while it is checked", async () => {
    await machine()
    const server = fakeChat((id) => ({ ...claim, id }))
    const { daemon } = fakeDaemon(server.calls, async () => undefined)
    let pkg: InstalledPackage | undefined = { ...installed, digest: OTHER }
    const made = await runner(server.chat, daemon, { pkg: () => pkg })
    root = made.root
    await wakeAndSettle(made.r)
    expect(server.finishes[0]).toMatchObject({ error: PACKAGE_UNAVAILABLE_TEXT })
    pkg = installed
    await wakeAndSettle(made.r, DIGEST, RUN2)
    expect(server.finishes[1]).toMatchObject({ status: "done" })
  })
})

describe("run prompt (PROGRAM-v6 A1 prompt line)", () => {
  const inputs = { imported: ["a.pdf"], failed: [] }

  test("says the skill is already loaded when the preload succeeded", () => {
    const text = prompt(claim, "C:\\runs\\r1", inputs, true)
    expect(text.split("\n")[0]).toBe(
      "Skill kbd (scripts/run.py) is already loaded in this session; do not load it again. Run it for the request below.",
    )
    expect(text).toContain("Inputs in assets/: a.pdf")
  })

  test("asks the model to run the skill when the preload did not load it", () => {
    expect(prompt(claim, "C:\\runs\\r1", inputs).split("\n")[0]).toBe(
      "Run skill kbd (scripts/run.py) for the request below.",
    )
    expect(prompt(claim, "C:\\runs\\r1", inputs, false)).toBe(prompt(claim, "C:\\runs\\r1", inputs))
  })

  test("the session prompt carries a successful preload", async () => {
    await machine()
    const server = fakeChat()
    const { daemon, session } = fakeDaemon(server.calls, async () => undefined)
    const made = await runner(server.chat, daemon, { preload: async () => true })
    root = made.root
    await wakeAndSettle(made.r)
    expect(session.prompts[0]).toStartWith("Skill kbd (scripts/run.py) is already loaded")
  })

  test("the session prompt falls back to the run line when preload fails", async () => {
    await machine()
    const server = fakeChat()
    const { daemon, session } = fakeDaemon(server.calls, async () => undefined)
    const made = await runner(server.chat, daemon, { preload: async () => Promise.reject(new Error("failed")) })
    root = made.root
    await wakeAndSettle(made.r)
    expect(session.prompts[0]).toStartWith("Run skill kbd")
  })
})
