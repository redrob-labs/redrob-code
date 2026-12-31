import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { ChatError } from "../../src/desk/auth"
import {
  ExecutorRunner,
  executorPath,
  prompt,
  type ExecutorDaemon,
  type InstalledPackage,
} from "../../src/desk/executor"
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

const installed: InstalledPackage = { root: tmpdir(), digest: DIGEST, version: "1.0.0" }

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
    executorUpload: async (
      _auth: ExecutorAuth,
      _file: { name: string; bytes: Uint8Array; engineAttachmentId: string },
    ) => ({
      attachmentId: "att",
      duplicate: false,
      version: 1,
    }),
    executorEvent: async (auth: ExecutorAuth) => ({ duplicate: false, version: auth.version + 1 }),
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
    expect(server.finishes).toEqual([
      { completionVersion: 1, status: "failed", text: INTERRUPTED_TEXT, error: INTERRUPTED_TEXT },
    ])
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

    // A cancel that moved the version is acted on in this beat, not one beat later.
    const movedCancel = fakeChat([
      new ChatError(409, "moved", {
        statusCode: 409,
        code: "moved",
        message: "moved",
        status: "running",
        version: 6,
        cancelRequested: true,
      }),
    ])
    await wakeAndSettle(await runner(movedCancel.chat, fakeDaemon(movedCancel.calls)))
    expect(movedCancel.calls).toEqual(["claim", "create", "beat working v3", "interrupt ses_run", "finish cancelled"])

    // A moved version whose run is already final (the sweep failed it) also ends the run in this beat.
    const movedFinal = fakeChat([
      new ChatError(409, "moved", {
        statusCode: 409,
        code: "moved",
        message: "moved",
        status: "failed",
        version: 6,
        cancelRequested: false,
      }),
    ])
    await wakeAndSettle(await runner(movedFinal.chat, fakeDaemon(movedFinal.calls)))
    expect(movedFinal.calls).toEqual(["claim", "create", "beat working v3", "interrupt ses_run", "finish cancelled"])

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

  test("two wakes for one run claim once and keep the run key", async () => {
    await machine()
    // The first beat cancels, so the one run ends by itself.
    const server = fakeChat([{ status: "running", version: 4, cancelRequested: true, leaseUntil: null }])
    const r = await runner(server.chat, fakeDaemon(server.calls))
    const wake = { v: 1 as const, runId: RUN, nonce: NONCE, skill: "kbd", digest: DIGEST }
    await Promise.all([r.wake(wake), r.wake(wake)])
    await Promise.all([...r.running])
    expect(server.calls.filter((call) => call === "claim")).toEqual(["claim"])
    expect(server.finishes).toEqual([{ completionVersion: 1, status: "cancelled" }])
  })

  test("a failure after the session started interrupts it before the run fails", async () => {
    await machine()
    const failing = (calls: string[], never = false): ExecutorDaemon => {
      const inner = fakeDaemon(calls, { never })
      return {
        raw: (async (method: string, p: string, body?: unknown) => {
          if (p.endsWith("/prompt")) throw new Error("daemon went away")
          return inner.raw(method as "GET", p, body)
        }) as ExecutorDaemon["raw"],
      }
    }
    const notBeats = (calls: string[]) => calls.filter((call) => !call.startsWith("beat"))
    const server = fakeChat()
    await wakeAndSettle(await runner(server.chat, failing(server.calls)))
    expect(notBeats(server.calls)).toEqual(["claim", "create", "interrupt ses_run", "finish failed"])
    expect(server.finishes).toEqual([{ completionVersion: 1, status: "failed", error: "daemon went away" }])
    expect((await journal()).runs).toEqual({})

    // The session does not confirm it stopped: no finish, the entry stays for recovery.
    const stuck = fakeChat()
    await wakeAndSettle(await runner(stuck.chat, failing(stuck.calls, true), 20))
    expect(notBeats(stuck.calls)).toEqual(["claim", "create", "interrupt ses_run"])
    expect((await journal()).runs[RUN]).toMatchObject({ secret: claim.executorSecret, sessionId: "ses_run" })
  })

  test("an unreadable journal is kept and blocks new claims", async () => {
    await mkdir(path.dirname(executorPath()), { recursive: true })
    await writeFile(executorPath(), "{ not json")
    const server = fakeChat()
    const r = await runner(server.chat, fakeDaemon(server.calls))
    await r.wake({ v: 1, runId: RUN, nonce: NONCE, skill: "kbd", digest: DIGEST }).catch(() => undefined)
    await r.tick()
    expect(server.calls).toEqual([])
    expect(await readFile(executorPath(), "utf8")).toBe("{ not json")
  })
})

describe("desk executor prompt", () => {
  test("prompt asks for the request language", () => {
    const text = prompt({ ...claim, requestText: "보고서를 만들어 줘" }, "C:\\Runs\\r1", { imported: [], failed: [] })
    const lines = text.split("\n")
    // The instruction sits before the request, outside the user's own text.
    expect(lines).toContain("Reply in the language of the request.")
    expect(lines.indexOf("Reply in the language of the request.")).toBeLessThan(lines.indexOf("Request:"))
    expect(text.endsWith("Request:\n보고서를 만들어 줘")).toBe(true)
  })
})

describe("desk executor results", () => {
  /** An engine whose turn ends with an answer after one active look. */
  function answering(calls: string[]): ExecutorDaemon {
    let looks = 0
    return {
      raw: (async (method: string, p: string) => {
        if (method === "POST" && p.startsWith("/session?directory=")) {
          calls.push("create")
          return { status: 200, body: { id: "ses_run" } }
        }
        if (p.endsWith("/prompt")) {
          calls.push("prompt")
          return { status: 200, body: {} }
        }
        if (p === "/api/session/active") return { status: 200, body: { data: looks++ === 0 ? { ses_run: {} } : {} } }
        if (p.endsWith("/context"))
          return {
            status: 200,
            body: { data: [{ type: "assistant", time: { completed: 1 }, content: [{ type: "text", text: "Done." }] }] },
          }
        return { status: 404 }
      }) as ExecutorDaemon["raw"],
    }
  }

  async function withFile(bytes: number) {
    const dir = await mkdtemp(path.join(tmpdir(), "exec-out-"))
    const file = path.join(dir, "brief.docx")
    await writeFile(file, Buffer.alloc(bytes, 1))
    return { dir, file }
  }

  const announce = (file: string) => () => [
    {
      sessionID: "ses_run",
      id: "eng_1",
      name: "brief.docx",
      mime: "application/octet-stream",
      size: 0,
      source: "share" as const,
      path: file,
    },
  ]

  const results = async (
    chat: ReturnType<typeof fakeChat>["chat"],
    calls: string[],
    attachments: () => ReturnType<ReturnType<typeof announce>>,
  ) => {
    root = await mkdtemp(path.join(tmpdir(), "exec-"))
    return new ExecutorRunner(chat, answering(calls), quiet, {
      pollMs: 1,
      beatMs: 60_000,
      interruptWaitMs: 50,
      installed: async () => installed,
      runRoot: async () => root,
      attachments,
    })
  }

  test("a finished run uploads its announced file and finishes completed", async () => {
    await machine()
    const out = await withFile(10)
    const server = fakeChat()
    const uploads: { version: number; id: string; size: number }[] = []
    server.chat.executorUpload = async (auth, file) => {
      server.calls.push("upload")
      uploads.push({ version: auth.version, id: file.engineAttachmentId, size: file.bytes.length })
      return { attachmentId: "att_1", duplicate: false, version: auth.version + 1 }
    }
    await wakeAndSettle(await results(server.chat, server.calls, announce(out.file)))
    expect(server.calls).toEqual([
      "claim",
      "create",
      "beat working v3",
      "prompt",
      "beat finishing v4",
      "upload",
      "finish done",
    ])
    expect(uploads).toEqual([{ version: 5, id: "eng_1", size: 10 }])
    expect(server.finishes).toEqual([{ completionVersion: 1, status: "done", text: "Done.", files: ["att_1"] }])
    expect((await journal()).runs).toEqual({})
    await rm(out.dir, { recursive: true, force: true })
  })

  test("a lost upload answer or a moved version is sent again with the same id", async () => {
    await machine()
    const out = await withFile(10)
    const server = fakeChat()
    const uploads: { version: number; id: string }[] = []
    const answers: (Error | undefined)[] = [
      new Error("socket hang up"),
      new ChatError(409, "moved", { statusCode: 409, code: "moved", message: "moved", version: 8 }),
    ]
    server.chat.executorUpload = async (auth, file) => {
      uploads.push({ version: auth.version, id: file.engineAttachmentId })
      const next = answers.shift()
      if (next) throw next
      return { attachmentId: "att_1", duplicate: true, version: auth.version + 1 }
    }
    await wakeAndSettle(await results(server.chat, server.calls, announce(out.file)))
    expect(uploads).toEqual([
      { version: 5, id: "eng_1" },
      { version: 5, id: "eng_1" },
      { version: 8, id: "eng_1" },
    ])
    expect(server.finishes).toEqual([{ completionVersion: 1, status: "done", text: "Done.", files: ["att_1"] }])
    await rm(out.dir, { recursive: true, force: true })
  })

  test("a moved upload answer that carries a cancel is not sent again", async () => {
    await machine()
    const out = await withFile(10)
    const server = fakeChat()
    let uploads = 0
    server.chat.executorUpload = async () => {
      uploads += 1
      throw new ChatError(409, "moved", {
        statusCode: 409,
        code: "moved",
        message: "moved",
        status: "running",
        version: 8,
        cancelRequested: true,
      })
    }
    await wakeAndSettle(await results(server.chat, server.calls, announce(out.file)))
    expect(uploads).toBe(1)
    expect(server.finishes).toEqual([{ completionVersion: 1, status: "cancelled" }])
    await rm(out.dir, { recursive: true, force: true })
  })

  test("a result file over the run's file limit is omitted without being read", async () => {
    await machine()
    const out = await withFile(claim.limits.maxFileBytes + 1)
    const server = fakeChat()
    let uploaded = 0
    server.chat.executorUpload = async () => {
      uploaded += 1
      return { attachmentId: "att_1", duplicate: false, version: 1 }
    }
    await wakeAndSettle(await results(server.chat, server.calls, announce(out.file)))
    expect(uploaded).toBe(0)
    expect(server.finishes).toEqual([
      {
        completionVersion: 1,
        status: "done",
        text: "Done.",
        omitted: [{ name: "brief.docx", reason: "too large for this run" }],
      },
    ])
    await rm(out.dir, { recursive: true, force: true })
  })

  test("omitted result names are capped by code points", async () => {
    await machine()
    const out = await withFile(claim.limits.maxFileBytes + 1)
    const server = fakeChat()
    const name = "😀".repeat(205)
    const attachments = () => [
      {
        sessionID: "ses_run",
        id: "eng_1",
        name,
        mime: "application/octet-stream",
        size: 0,
        source: "share" as const,
        path: out.file,
      },
    ]
    await wakeAndSettle(await results(server.chat, server.calls, attachments))
    expect([...(server.finishes[0]?.omitted?.[0]?.name ?? "")]).toHaveLength(200)
    await rm(out.dir, { recursive: true, force: true })
  })

  test("a refused finish is logged once and removed from the journal", async () => {
    await machine()
    const warnings: string[] = []
    const server = fakeChat()
    server.chat.executorFinish = async () => {
      server.calls.push("finish refused")
      throw new ChatError(400, "invalid finish")
    }
    root = await mkdtemp(path.join(tmpdir(), "exec-"))
    const r = new ExecutorRunner(
      server.chat,
      answering(server.calls),
      { info: () => undefined, warn: (line) => warnings.push(line) },
      {
        pollMs: 1,
        beatMs: 60_000,
        installed: async () => installed,
        runRoot: async () => root,
        attachments: () => [],
      },
    )
    await wakeAndSettle(r)
    await r.tick()
    expect(server.calls.filter((call) => call === "finish refused")).toHaveLength(1)
    expect(warnings.some((line) => line.includes("was refused"))).toBe(true)
    expect((await journal()).runs).toEqual({})
  })

  test("a finish the server did not get stays in the journal and is sent again on a tick", async () => {
    await machine()
    const server = fakeChat()
    let fail = true
    server.chat.executorFinish = async (auth, body) => {
      server.calls.push(`finish ${body.status} v${auth.version}`)
      if (fail) throw new Error("offline")
      server.finishes.push(body)
    }
    const r = await results(server.chat, server.calls, () => [])
    await wakeAndSettle(r)
    expect(server.calls.at(-1)).toBe("finish done v5")
    const kept = (await journal()).runs[RUN] as { finish?: FinishRequest; version?: number }
    expect(kept).toMatchObject({ version: 5, finish: { completionVersion: 1, status: "done", text: "Done." } })

    fail = false
    await r.tick()
    expect(server.calls.at(-1)).toBe("finish done v5")
    expect(server.finishes).toEqual([{ completionVersion: 1, status: "done", text: "Done." }])
    expect((await journal()).runs).toEqual({})
  })
})
