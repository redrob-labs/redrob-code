import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { ChatError } from "../../src/desk/auth"
import { ExecutorRunner, executorPath, type ExecutorDaemon, type InstalledPackage } from "../../src/desk/executor"
import {
  INTERRUPTED_TEXT,
  type Beat,
  type ClaimResult,
  type ExecutorAuth,
  type FinishRequest,
  type ProgressRequest,
} from "../../src/desk/executor-contract"
import { machine, settingsPath } from "../../src/desk/settings"

const quiet = { info: () => undefined, warn: () => undefined }
const RUN = "0b3c9f4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f"
const DIGEST = "a".repeat(64)
const NONCE = "n".repeat(43)

const claim: ClaimResult = {
  id: RUN,
  version: 3,
  status: "claimed",
  skill: { name: "kbd", version: "1.0.0", entry: "scripts/run.py", fingerprint: "0011aabb" },
  executorSecret: "s".repeat(43),
  requestText: "Make the brief",
  attachments: [],
  packageDigest: DIGEST,
  grantAccepted: false,
  effort: null,
  limits: { maxFiles: 12, maxFileBytes: 10485760, maxBytes: 62914560, maxScriptRuns: 60, lifetimeMinutes: 60 },
}

const installed: InstalledPackage = { root: tmpdir(), digest: DIGEST, version: "1.0.0", files: new Map() }

/** Records every call in order; beats answer from `beats` (a value or an error), then plain `running`. */
function fakeChat(beats: (Beat | ChatError)[] = []) {
  const calls: string[] = []
  const finishes: FinishRequest[] = []
  const progress: ProgressRequest[] = []
  const chat = {
    executorClaim: async () => {
      calls.push("claim")
      return claim
    },
    executorInputUrl: async () => ({ url: "", expiresIn: 0 }),
    executorProgress: async (auth: ExecutorAuth, body: ProgressRequest) => {
      calls.push(`beat ${body.stage} v${auth.version}`)
      progress.push(body)
      const next = beats.shift()
      if (next instanceof ChatError) throw next
      return next ?? { status: "running" as const, version: auth.version + 1, cancelRequested: false, leaseUntil: null }
    },
    executorUpload: async () => ({ attachmentId: "att", duplicate: false, version: 1 }),
    executorFinish: async (_auth: ExecutorAuth, body: FinishRequest) => {
      calls.push(`finish ${body.status}`)
      finishes.push(body)
    },
  }
  return { chat, calls, finishes, progress }
}

/** An engine whose session stays active until interrupted (or `stopsAfter` looks after it). */
function fakeDaemon(calls: string[], opts: { stopsAfter?: number; never?: boolean } = {}) {
  let running = true
  let looks = 0
  const daemon: ExecutorDaemon = {
    raw: (async (method: string, p: string) => {
      if (method === "POST" && p.startsWith("/session?directory=")) {
        calls.push("create")
        return { status: 200, body: { id: "ses_run" } }
      }
      if (p.endsWith("/prompt")) return { status: 200, body: {} }
      if (p.endsWith("/interrupt")) {
        calls.push(`interrupt ${p.split("/")[3]}`)
        if (!opts.never) running = false
        return { status: 204 }
      }
      if (p === "/api/session/active") {
        looks += 1
        if (opts.stopsAfter !== undefined && looks > opts.stopsAfter) running = false
        return { status: 200, body: { data: running ? { ses_run: {}, ses_old: {} } : {} } }
      }
      if (p.endsWith("/context")) return { status: 200, body: { data: [] } }
      return { status: 404 }
    }) as ExecutorDaemon["raw"],
  }
  return daemon
}

let root = ""
async function runner(chat: ReturnType<typeof fakeChat>["chat"], daemon: ExecutorDaemon, interruptWaitMs = 200) {
  root = await mkdtemp(path.join(tmpdir(), "exec-"))
  return new ExecutorRunner(chat, daemon, quiet, {
    pollMs: 1,
    beatMs: 5,
    interruptWaitMs,
    installed: async () => installed,
    runRoot: async () => root,
  })
}

const journal = async () => JSON.parse(await readFile(executorPath(), "utf8")) as { runs: Record<string, unknown> }

async function wakeAndSettle(r: ExecutorRunner) {
  await r.wake({ v: 1, runId: RUN, nonce: NONCE, skill: "kbd", digest: DIGEST })
  await Promise.all([...r.running])
}

afterEach(async () => {
  await rm(executorPath(), { force: true })
  await rm(settingsPath(), { force: true })
  if (root) await rm(root, { recursive: true, force: true })
})

describe("desk executor", () => {
  test("recovery interrupts before failing the run", async () => {
    await mkdir(path.dirname(executorPath()), { recursive: true })
    const entry = { at: 1, version: 7, digest: DIGEST, secret: "k".repeat(43), sessionId: "ses_old" }
    await writeFile(executorPath(), JSON.stringify({ runs: { [RUN]: entry } }))

    // The session does not stop within the wait: no finish, the entry stays for the next tick.
    const stuck = fakeChat()
    const stuckRunner = await runner(stuck.chat, fakeDaemon(stuck.calls, { never: true }), 20)
    await stuckRunner.tick()
    expect(stuck.calls).toEqual(["interrupt ses_old"])
    expect(stuck.finishes).toEqual([])
    expect((await journal()).runs[RUN]).toEqual(entry)

    // Next tick it stops: interrupted is recorded, then the run is failed once, then forgotten.
    const server = fakeChat()
    const r = await runner(server.chat, fakeDaemon(server.calls))
    await r.tick()
    expect(server.calls).toEqual(["interrupt ses_old", "finish failed"])
    expect(server.finishes).toEqual([{ completionVersion: 1, status: "failed", error: INTERRUPTED_TEXT }])
    expect((await journal()).runs).toEqual({})
    // Never run again: a later wake for the same run is a new claim only if the server still offers it.
    expect(server.calls.includes("claim")).toBe(false)
  })

  test("beat outcomes", async () => {
    await machine()
    const running = (version: number, cancelRequested = false): Beat => ({
      status: "running",
      version,
      cancelRequested,
      leaseUntil: null,
    })

    // Cancel requested on a beat: interrupt, then finish cancelled.
    const cancel = fakeChat([running(4), running(5, true)])
    await wakeAndSettle(await runner(cancel.chat, fakeDaemon(cancel.calls)))
    expect(cancel.calls).toEqual([
      "claim",
      "create",
      "beat working v3",
      "beat working v4",
      "interrupt ses_run",
      "finish cancelled",
    ])
    expect(cancel.finishes).toEqual([{ completionVersion: 1, status: "cancelled" }])
    expect(cancel.progress[0]).toMatchObject({ seq: 1, sessionId: "ses_run" })
    expect((await journal()).runs).toEqual({})

    // 409 moved: take the version and go on; 409 machine: interrupt and stop with no finish.
    const machineConflict = fakeChat([
      new ChatError(409, "moved", { statusCode: 409, code: "moved", message: "moved", version: 9 }),
      new ChatError(409, "machine", { statusCode: 409, code: "machine", message: "machine" }),
    ])
    await wakeAndSettle(await runner(machineConflict.chat, fakeDaemon(machineConflict.calls)))
    expect(machineConflict.calls).toEqual([
      "claim",
      "create",
      "beat working v3",
      "beat working v9",
      "interrupt ses_run",
    ])
    expect((await journal()).runs).toEqual({})

    // 401 (the run key refused): interrupt, stop beating, no finish; the sweep closes the message.
    const unauthorized = fakeChat([running(4), new ChatError(401, "run key")])
    await wakeAndSettle(await runner(unauthorized.chat, fakeDaemon(unauthorized.calls)))
    expect(unauthorized.calls).toEqual(["claim", "create", "beat working v3", "beat working v4", "interrupt ses_run"])
    expect((await journal()).runs).toEqual({})

    // 409 stopped (the run is final on the server): interrupt, then the cancelled finish.
    const stopped = fakeChat([
      new ChatError(409, "stopped", { statusCode: 409, code: "stopped", message: "stopped", status: "cancelled" }),
    ])
    await wakeAndSettle(await runner(stopped.chat, fakeDaemon(stopped.calls)))
    expect(stopped.calls).toEqual(["claim", "create", "beat working v3", "interrupt ses_run", "finish cancelled"])
  })
})
