import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { AccessTokens, AppToken, ChatApi, ChatError } from "../../src/desk/auth"
import { ExecutorRunner, executorPath, type ExecutorDaemon, type InstalledPackage } from "../../src/desk/executor"
import type {
  ClaimResult,
  EventRequest,
  ExecutorAuth,
  FinishRequest,
  ProgressRequest,
  UploadFile,
} from "../../src/desk/executor-contract"
import { NO_PREVIEW_CONSENT_CODE, PREVIEW_LIMITS } from "../../src/desk/executor-contract"
import { eventRequest, journal, noConsent, previewOf, runnerState, sendEvents, serial } from "../../src/desk/run-events"
import { machine, settingsPath } from "../../src/desk/settings"
import type { Logger } from "../../src/desk/relay"

const quiet: Logger = { info: () => undefined, warn: () => undefined }
const RUN = "1c4d0a5f-2b3c-4d4e-9f0a-1b2c3d4e5f60"
const DIGEST = "b".repeat(64)
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3, 4])
const hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

const claim = (previewsAllowed?: boolean): ClaimResult => ({
  id: RUN,
  version: 3,
  status: "claimed",
  skill: { name: "kbd", version: "1.0.0", entry: "scripts/pipeline/run.py", fingerprint: "00" },
  executorSecret: "s".repeat(43),
  requestText: "Make the brief",
  attachments: [],
  packageDigest: DIGEST,
  grantAccepted: false,
  effort: null,
  limits: { maxFiles: 12, maxFileBytes: 10485760, maxBytes: 62914560, maxScriptRuns: 60, lifetimeMinutes: 60 },
  ...(previewsAllowed === undefined ? {} : { previewsAllowed }),
})

const installed: InstalledPackage = { root: tmpdir(), digest: DIGEST, version: "1.0.0" }

const lines = (...events: object[]) => events.map((event) => JSON.stringify(event)).join("\n") + "\n"

/** A Chat API that records every call and how many were in flight at once. */
function fakeChat(run: ClaimResult) {
  const calls: string[] = []
  const progress: ProgressRequest[] = []
  const uploads: UploadFile[] = []
  const events: EventRequest[] = []
  const finishes: FinishRequest[] = []
  let inFlight = 0
  let maxInFlight = 0
  const track = async <T>(name: string, answer: () => T): Promise<T> => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    calls.push(name)
    await Bun.sleep(3)
    inFlight -= 1
    return answer()
  }
  const chat = {
    executorClaim: async () => run,
    executorInputUrl: async () => ({ url: "", expiresIn: 0 }),
    executorProgress: (auth: ExecutorAuth, body: ProgressRequest) =>
      track(`beat ${body.stage}`, () => {
        progress.push(body)
        return { status: "running" as const, version: auth.version + 1, cancelRequested: false, leaseUntil: null }
      }),
    executorUpload: (auth: ExecutorAuth, file: UploadFile) =>
      track(`upload ${file.engineAttachmentId}`, () => {
        uploads.push(file)
        return { attachmentId: `att-${file.engineAttachmentId}`, duplicate: false, version: auth.version + 1 }
      }),
    executorEvent: (auth: ExecutorAuth, body: EventRequest) =>
      track(`event ${body.seq}`, () => {
        events.push(body)
        return { duplicate: false, version: auth.version + 1 }
      }),
    executorFinish: (_auth: ExecutorAuth, body: FinishRequest) =>
      track(`finish ${body.status}`, () => void finishes.push(body)),
  }
  return { chat, calls, progress, uploads, events, finishes, maxInFlight: () => maxInFlight }
}

/**
 * An engine whose turn stays active for `looks` looks and then answers. `onCreate` and `onPrompt` get the run
 * folder, as the skill's runner would write into it.
 */
function daemon(opts: {
  looks?: number
  onCreate?: (folder: string) => Promise<void>
  onPrompt?: (folder: string) => Promise<void>
  onInterrupt?: () => void
}): ExecutorDaemon {
  let folder = ""
  let looks = 0
  return {
    raw: (async (method: string, p: string) => {
      if (method === "POST" && p.startsWith("/session?directory=")) {
        folder = decodeURIComponent(p.slice("/session?directory=".length))
        await opts.onCreate?.(folder)
        return { status: 200, body: { id: "ses_run" } }
      }
      if (p.endsWith("/prompt")) {
        await opts.onPrompt?.(folder)
        return { status: 200, body: {} }
      }
      if (method === "POST" && p.endsWith("/interrupt")) {
        opts.onInterrupt?.()
        return { status: 200, body: {} }
      }
      if (p === "/api/session/active")
        return { status: 200, body: { data: looks++ < (opts.looks ?? 1) ? { ses_run: {} } : {} } }
      if (p.endsWith("/context"))
        return {
          status: 200,
          body: { data: [{ type: "assistant", time: { completed: 1 }, content: [{ type: "text", text: "Done." }] }] },
        }
      return { status: 404 }
    }) as ExecutorDaemon["raw"],
  }
}

const writeRun = async (folder: string, relative: string, data: string | Uint8Array) => {
  await mkdir(path.dirname(path.join(folder, relative)), { recursive: true })
  await writeFile(path.join(folder, relative), data)
}

const roots: string[] = []
async function runOnce(chat: ReturnType<typeof fakeChat>["chat"], engine: ExecutorDaemon, pollMs = 1, log = quiet) {
  const root = await mkdtemp(path.join(tmpdir(), "exec-events-"))
  roots.push(root)
  const r = new ExecutorRunner(chat, engine, log, {
    pollMs,
    beatMs: 2,
    tailMs: 2,
    interruptWaitMs: 50,
    installed: async () => installed,
    runRoot: async () => root,
    attachments: () => [],
  })
  await r.wake({ v: 1, runId: RUN, nonce: "n".repeat(43), skill: "kbd", digest: DIGEST })
  await Promise.all([...r.running])
}

afterEach(async () => {
  await rm(executorPath(), { force: true })
  await rm(settingsPath(), { force: true })
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe("runner stage events", () => {
  test("upload then event once", async () => {
    // A fake Chat API over HTTP: E8 and E10 are idempotent as the spec says; the first E10 of seq 2 is stored
    // and then answered 503 (a lost answer).
    const files = new Map<string, { purpose: string | null; size: number }>()
    const fileCalls: string[] = []
    const stored = new Map<number, string>()
    const eventCalls: number[] = []
    let lose = true
    let version = 10
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const url = new URL(request.url)
        if (url.pathname === `/chat/executor-runs/${RUN}/files`) {
          const form = await request.formData()
          const id = String(form.get("engineAttachmentId"))
          fileCalls.push(id)
          const duplicate = files.has(id)
          if (!duplicate)
            files.set(id, {
              purpose: form.get("purpose") as string | null,
              size: (form.get("file") as Blob).size,
            })
          return Response.json({ attachmentId: `att-${id}`, duplicate, version: ++version })
        }
        if (url.pathname === `/chat/executor-runs/${RUN}/events`) {
          const body = (await request.json()) as EventRequest & Record<string, unknown>
          eventCalls.push(body.seq)
          const { machineId: _m, version: _v, packageDigest: _d, ...event } = body
          const hash = JSON.stringify(event)
          if (stored.has(body.seq))
            return stored.get(body.seq) === hash
              ? Response.json({ duplicate: true, version })
              : Response.json({ message: "other content" }, { status: 409 })
          if (body.seq !== stored.size + 1) return Response.json({ expectedSeq: stored.size + 1 }, { status: 422 })
          stored.set(body.seq, hash)
          version += 1
          if (body.seq === 2 && lose) {
            lose = false
            return new Response("lost", { status: 503 })
          }
          return Response.json({ duplicate: false, version })
        }
        return new Response("no", { status: 404 })
      },
    })
    try {
      const app = new AppToken()
      app.set("token", Date.now() + 3_600_000)
      const api = new ChatApi(`http://127.0.0.1:${server.port}`, new AccessTokens("http://127.0.0.1:1", {
        get: async () => undefined,
        set: async () => undefined,
        delete: async () => undefined,
      }, app))
      const folder = await mkdtemp(path.join(tmpdir(), "events-run-"))
      roots.push(folder)
      await writeRun(folder, "png/p01.png", PNG)
      await writeRun(folder, "png/p02.png", PNG)
      await writeRun(
        folder,
        ".run/events.jsonl",
        lines(
          { seq: 1, kind: "page", pass: 1, page: 1, pages: 2, file: "png/p01.png", sha256: hex(PNG) },
          { seq: 2, kind: "page", pass: 1, page: 2, pages: 2, file: "png/p02.png", sha256: hex(PNG) },
          { seq: 3, kind: "review", pass: 1, verdict: "ok", ai: 0, q: "A", gate: "met", notes: "Fine." },
        ),
      )
      // `sent` is kept on disk, as in executor.json; a restart reads it back.
      const savedFile = path.join(folder, "sent.json")
      const pass = async () => {
        let auth: ExecutorAuth = { runId: RUN, secret: "k", machineId: "m", version: 10, packageDigest: DIGEST }
        const queue = serial()
        const sent = JSON.parse(await readFile(savedFile, "utf8").catch(() => "0")) as number
        return sendEvents({
          folder,
          sent,
          call: (job) =>
            queue(async () => {
              const out = await job(auth)
              auth = { ...auth, version: out.version }
              return out
            }),
          upload: (a, file) => api.executorUpload(a, file),
          event: (a, body) => api.executorEvent(a, body),
          save: (n) => writeFile(savedFile, JSON.stringify(n)),
          stopped: () => false,
          warn: () => undefined,
        })
      }
      await expect(pass()).rejects.toMatchObject({ status: 503 })
      expect(JSON.parse(await readFile(savedFile, "utf8"))).toBe(1)
      // After the restart: seq 1 is not sent again; seq 2's preview and event replay as duplicates; then seq 3.
      expect(await pass()).toBe(3)
      expect(fileCalls).toEqual(["preview:1", "preview:2", "preview:2"])
      expect(eventCalls).toEqual([1, 2, 2, 3])
      expect([...stored.keys()]).toEqual([1, 2, 3])
      expect(files.get("preview:1")).toEqual({ purpose: "preview", size: PNG.length })
      expect(JSON.parse(stored.get(2)!)).toMatchObject({ seq: 2, kind: "page", attachmentId: "att-preview:2" })
      expect(JSON.parse(stored.get(3)!)).toMatchObject({ seq: 3, kind: "review", text: expect.stringContaining("Fine.") })
    } finally {
      server.stop(true)
    }
  })

  test("event file rules", async () => {
    await machine()
    const server = fakeChat(claim(true))
    const outside = await mkdtemp(path.join(tmpdir(), "events-outside-"))
    roots.push(outside)
    await writeFile(path.join(outside, "p.png"), PNG)
    const warnings: string[] = []
    await runOnce(
      server.chat,
      daemon({
        onPrompt: async (folder) => {
          await writeRun(folder, "png/p01.png", PNG)
          await writeRun(folder, "png/big.png", new Uint8Array(1_572_865).fill(0x89))
          await writeRun(folder, "png/text.png", "not an image")
          await mkdir(path.join(folder, "png", "folder"), { recursive: true })
          await symlink(outside, path.join(folder, "png", "linked"), "junction")
          const page = (seq: number, file: string, sha256 = hex(PNG)) => ({
            seq,
            kind: "page",
            pass: 1,
            page: seq,
            pages: 9,
            file,
            sha256,
          })
          await writeRun(
            folder,
            ".run/events.jsonl",
            lines(
              page(1, "png/p01.png"),
              page(2, path.join(outside, "p.png")),
              page(3, "../outside/p.png"),
              page(4, "png/linked/p.png"),
              page(5, "png/big.png"),
              page(6, "png/text.png"),
              page(7, "png/p01.png", "0".repeat(64)),
              page(8, "png\\p01.png"),
              page(9, "png/p01.png%2e"),
              page(10, "png/folder"),
            ),
          )
        },
      }),
      1,
      { info: () => undefined, warn: (line: string) => warnings.push(line) },
    )
    // Only the plain in-folder files are uploaded; every other line goes out without a file and with a note.
    expect(server.uploads.map((file) => [file.engineAttachmentId, file.purpose, file.name])).toEqual([
      ["preview:1", "preview", "p01.png"],
      ["preview:8", "preview", "p01.png"],
    ])
    expect(server.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    for (const event of server.events) {
      if (event.seq === 1 || event.seq === 8) {
        expect(event.attachmentId).toBe(`att-preview:${event.seq}`)
        expect(event.noteCode).toBeUndefined()
      } else {
        expect(event.attachmentId).toBeUndefined()
        expect(event.noteCode).toBe(event.seq === 5 ? "preview_too_large" : "preview_refused")
      }
    }
    expect(server.events.find((event) => event.seq === 5)?.noteCode).toBe("preview_too_large")
    expect(server.events.find((event) => event.seq === 6)?.noteCode).toBe("preview_refused")
    expect(server.events.find((event) => event.seq === 4)?.noteCode).toBe("preview_refused")
    expect(warnings).toContain("executor: preview 4 not sent: a link")
    expect(warnings).toContain("executor: preview 6 not sent: not a PNG, JPEG or WebP image")
    expect(warnings).toContain("executor: preview 10 not sent: not a regular file")
    // Every event is in before the finish.
    expect(server.calls.indexOf("finish done")).toBeGreaterThan(server.calls.indexOf("event 10"))
  })

  test("no consent sends counts only", async () => {
    await machine()
    for (const consent of [false, undefined]) {
      const server = fakeChat(claim(consent))
      await runOnce(
        server.chat,
        daemon({
          looks: 4,
          onCreate: (folder) => writeRun(folder, ".run/state.json", JSON.stringify({ stage: "build", counts: { pages: 3 } })),
          onPrompt: async (folder) => {
            await writeRun(folder, "png/p01.png", PNG)
            await writeRun(
              folder,
              ".run/events.jsonl",
              lines(
                { seq: 1, kind: "brief", text: "Quarterly report for ACME, from the files on this PC" },
                { seq: 2, kind: "page", pass: 1, page: 1, pages: 3, file: "png/p01.png", sha256: hex(PNG) },
              ),
            )
          },
        }),
        3,
      )
      // No E8 preview and no E10 at all; beats still carry the runner's stage and counts.
      expect(server.uploads).toEqual([])
      expect(server.events).toEqual([])
      expect(server.calls.some((call) => call.startsWith("event") || call.startsWith("upload"))).toBe(false)
      expect(server.progress[0]).toMatchObject({ stage: "build", counts: { pages: 3 } })
      expect(server.finishes).toMatchObject([{ status: "done" }])
      await rm(executorPath(), { force: true })
    }
  })

  test("a no-consent refusal stops stage events without failing the run", async () => {
    await machine()
    for (const refused of ["upload", "event"] as const) {
      const server = fakeChat(claim(true))
      const consent = () => new ChatError(403, "events: 403", undefined, NO_PREVIEW_CONSENT_CODE)
      const upload = server.chat.executorUpload
      const event = server.chat.executorEvent
      server.chat.executorUpload = async (auth, file) => {
        server.calls.push(`upload ${file.engineAttachmentId}`)
        if (refused === "upload") throw consent()
        return upload(auth, file)
      }
      server.chat.executorEvent = async (auth, body) => {
        server.calls.push(`event ${body.seq}`)
        if (refused === "event") throw consent()
        return event(auth, body)
      }
      await runOnce(
        server.chat,
        daemon({
          looks: 6,
          onPrompt: async (folder) => {
            await writeRun(folder, "png/p01.png", PNG)
            await writeRun(
              folder,
              ".run/events.jsonl",
              lines(
                { seq: 1, kind: "page", pass: 1, page: 1, pages: 2, file: "png/p01.png", sha256: hex(PNG) },
                { seq: 2, kind: "brief", text: "Brief" },
              ),
            )
          },
        }),
        3,
      )
      // One refused call, then nothing more for the run's events across later tail passes; the run finishes.
      const tried = server.calls.filter((call) => call.startsWith("upload") || call.startsWith("event"))
      expect(tried).toEqual(refused === "upload" ? ["upload preview:1"] : ["upload preview:1", "upload preview:1", "event 1"])
      expect(server.finishes).toMatchObject([{ status: "done" }])
      await rm(executorPath(), { force: true })
    }
  })

  test("beats from runner state", async () => {
    await machine()
    const server = fakeChat(claim(true))
    let folderSeen = ""
    await runOnce(
      server.chat,
      daemon({
        looks: 8,
        // The runner's state is there before the first beat; later it moves on and writes events.
        onCreate: async (folder) => {
          folderSeen = folder
          await writeRun(
            folder,
            ".run/state.json",
            JSON.stringify({ stage: "build", pass: 1, counts: { pages: 3, overlaps: 0, lost: 2, junk: "x" } }),
          )
        },
        onPrompt: async (folder) => {
          await writeRun(folder, "png/p01.png", PNG)
          await writeRun(
            folder,
            ".run/events.jsonl",
            lines(
              { seq: 1, kind: "brief", text: "Brief" },
              { seq: 2, kind: "page", pass: 1, page: 1, pages: 1, file: "png/p01.png", sha256: hex(PNG) },
            ),
          )
        },
      }),
      3,
    )
    expect(folderSeen).not.toBe("")
    expect(server.progress[0]).toMatchObject({ stage: "build", counts: { pages: 3, overlaps: 0, lost: 2 } })
    expect(server.progress[0]?.counts).toEqual({ pages: 3, overlaps: 0, lost: 2 })
    // `finishing` stays the engine's stage and still carries the runner's counts.
    expect(server.progress.at(-1)).toMatchObject({ stage: "finishing", counts: { pages: 3, overlaps: 0, lost: 2 } })
    expect(server.calls.filter((call) => call.startsWith("beat build")).length).toBeGreaterThan(1)
    expect(server.calls).toContain("upload preview:2")
    expect(server.calls.indexOf("upload preview:2")).toBeLessThan(server.calls.indexOf("event 2"))
    // E7, E8, E10 and E9 of the run never overlap.
    expect(server.maxInFlight()).toBe(1)
    expect(server.calls.at(-1)).toBe("finish done")
  })

  test("a failing run waits for its in-flight preview event before finish", async () => {
    await machine()
    const server = fakeChat(claim(true))
    let signalUpload!: () => void
    let releaseUpload!: () => void
    const uploadStarted = new Promise<void>((resolve) => (signalUpload = resolve))
    const uploadReleased = new Promise<void>((resolve) => (releaseUpload = resolve))
    server.chat.executorUpload = async (auth, file) => {
      server.calls.push(`upload ${file.engineAttachmentId}`)
      signalUpload()
      await uploadReleased
      return { attachmentId: `att-${file.engineAttachmentId}`, duplicate: false, version: auth.version + 1 }
    }
    await runOnce(
      server.chat,
      daemon({
        looks: 0,
        onPrompt: async (folder) => {
          await writeRun(folder, "png/p01.png", PNG)
          await writeRun(
            folder,
            ".run/events.jsonl",
            lines({ seq: 1, kind: "page", pass: 1, page: 1, pages: 1, file: "png/p01.png", sha256: hex(PNG) }),
          )
          await uploadStarted
          throw new Error("prompt failed")
        },
        onInterrupt: () => {
          setTimeout(releaseUpload, 10)
        },
      }),
      3,
    )
    expect(server.calls.indexOf("event 1")).toBeGreaterThan(server.calls.indexOf("upload preview:1"))
    expect(server.calls.indexOf("finish failed")).toBeGreaterThan(server.calls.indexOf("event 1"))
    expect(server.finishes).toMatchObject([{ status: "failed", error: "prompt failed" }])
  })

  test("another 403 does not stop stage events", async () => {
    await machine()
    const server = fakeChat(claim(true))
    const event = server.chat.executorEvent
    let refusals = 0
    server.chat.executorEvent = async (auth, body) => {
      if (refusals++ === 0) {
        server.calls.push(`refused ${body.seq}`)
        throw new ChatError(403, "events: 403", undefined, "Forbidden resource")
      }
      return event(auth, body)
    }
    await runOnce(
      server.chat,
      daemon({
        looks: 6,
        onPrompt: (folder) => writeRun(folder, ".run/events.jsonl", lines({ seq: 1, kind: "brief", text: "Brief" })),
      }),
      3,
    )
    // The refused seq is sent again on a later pass and lands; the run finishes.
    expect(server.calls).toContain("refused 1")
    expect(server.events.map((e) => e.seq)).toEqual([1])
    expect(server.finishes).toMatchObject([{ status: "done" }])
  })

  test("a refused event (400) stops stage events for the run", async () => {
    await machine()
    const server = fakeChat(claim(true))
    server.chat.executorEvent = async (_auth, body) => {
      server.calls.push(`event ${body.seq}`)
      throw new ChatError(400, "events: 400")
    }
    await runOnce(
      server.chat,
      daemon({
        looks: 6,
        onPrompt: (folder) =>
          writeRun(folder, ".run/events.jsonl", lines({ seq: 1, kind: "brief", text: "A" }, { seq: 2, kind: "brief", text: "B" })),
      }),
      3,
    )
    expect(server.calls.filter((call) => call.startsWith("event"))).toEqual(["event 1"])
    expect(server.finishes).toMatchObject([{ status: "done" }])
  })

  test("a non-gap 422 stops stage events instead of retrying it", async () => {
    await machine()
    const server = fakeChat(claim(true))
    server.chat.executorEvent = async (_auth, body) => {
      server.calls.push(`event ${body.seq}`)
      throw new ChatError(422, "events: 422")
    }
    await runOnce(
      server.chat,
      daemon({
        looks: 6,
        onPrompt: (folder) => writeRun(folder, ".run/events.jsonl", lines({ seq: 1, kind: "page" })),
      }),
      3,
    )
    expect(server.calls.filter((call) => call.startsWith("event"))).toEqual(["event 1"])
    expect(server.finishes).toMatchObject([{ status: "done" }])
  })
})

describe("stage event rules", () => {
  const folder = async () => {
    const root = await mkdtemp(path.join(tmpdir(), "events-rules-"))
    roots.push(root)
    return root
  }
  const auth: ExecutorAuth = { runId: RUN, secret: "k", machineId: "m", version: 1, packageDigest: DIGEST }

  test("no consent is only the API's no-consent code", () => {
    expect(noConsent(new ChatError(403, "x", undefined, NO_PREVIEW_CONSENT_CODE))).toBe(true)
    expect(noConsent(new ChatError(403, "x", undefined, "another_code"))).toBe(false)
    expect(noConsent(new ChatError(403, "x"))).toBe(false)
    expect(noConsent(new ChatError(400, "x", undefined, NO_PREVIEW_CONSENT_CODE))).toBe(false)
    expect(noConsent(new Error(NO_PREVIEW_CONSENT_CODE))).toBe(false)
  })

  test("journal grammar", async () => {
    const run = await folder()
    const cases: [string, number[]][] = [
      [lines({ seq: 1, kind: "brief" }, { seq: 2, kind: "page" }), [1, 2]],
      // A last line without its newline is not read yet.
      [lines({ seq: 1, kind: "brief" }) + JSON.stringify({ seq: 2, kind: "page" }), [1]],
      [lines({ seq: 1, kind: "brief" }) + "{not json\n" + lines({ seq: 2, kind: "page" }), [1]],
      [lines({ seq: 1, kind: "brief" }, { seq: 3, kind: "page" }), [1]],
      [lines({ seq: 2, kind: "brief" }), []],
      [lines({ seq: 1, kind: "brief" }, { seq: 2, kind: "other" }), [1]],
      [lines({ seq: "1", kind: "brief" }), []],
      ["null\n", []],
      [lines({ seq: 1, kind: "brief" }) + "\n\n" + lines({ seq: 2, kind: "review" }), [1, 2]],
      ["", []],
    ]
    for (const [text, seqs] of cases) {
      await writeRun(run, ".run/events.jsonl", text)
      expect((await journal(run, 0)).map((line) => line.seq)).toEqual(seqs)
    }
    await writeRun(run, ".run/events.jsonl", lines({ seq: 1, kind: "brief" }, { seq: 2, kind: "page" }))
    expect((await journal(run, 1)).map((line) => line.seq)).toEqual([2])
    expect(await journal(await folder(), 0)).toEqual([])
  })

  test("runner state values", async () => {
    const run = await folder()
    const cases: [string, object][] = [
      [JSON.stringify({ stage: "build", counts: { pages: 0, overlaps: 2, lost: 1 } }), {
        stage: "build",
        counts: { pages: 0, overlaps: 2, lost: 1 },
      }],
      [JSON.stringify({ stage: "other", counts: { pages: -1, overlaps: 1.5, lost: "2", junk: 3 } }), {}],
      [JSON.stringify({ stage: 3, counts: [1] }), {}],
      [JSON.stringify({ counts: { pages: Number.MAX_SAFE_INTEGER + 1, lost: 4 } }), { counts: { lost: 4 } }],
      [JSON.stringify({ stage: "finish", counts: null }), { stage: "finish" }],
      ["null", {}],
      ["{not json", {}],
    ]
    for (const [text, want] of cases) {
      await writeRun(run, ".run/state.json", text)
      expect(await runnerState(run)).toEqual(want)
    }
    expect(await runnerState(await folder())).toEqual({})
  })

  test("preview refusal has a stable kind independent of its log text", async () => {
    const run = await folder()
    await writeRun(run, "too-big.png", new Uint8Array(PREVIEW_LIMITS.maxPreviewBytes + 1))
    expect(await previewOf(run, { seq: 1, kind: "page", file: "too-big.png" })).toEqual({
      refused: "too large",
      kind: "too_large",
    })
  })

  test("event body numbers and clipping", () => {
    const line = (fields: Record<string, unknown>) =>
      ({ seq: 1, kind: "page", ...fields }) as Parameters<typeof eventRequest>[0]
    for (const n of [0, -1, 1.5, "2", 32_768, Number.NaN, null])
      expect(eventRequest(line({ pass: n, page: n, pages: n }), {})).toEqual({ seq: 1, kind: "page" })
    for (const n of [1, 32_767])
      expect(eventRequest(line({ pass: n, page: n, pages: n }), {})).toEqual({
        seq: 1,
        kind: "page",
        pass: n,
        page: n,
        pages: n,
      })
    // Clipped by characters, not UTF-16 units.
    const long = "가".repeat(4_001)
    expect([...eventRequest({ seq: 1, kind: "brief", text: long }, {}).text!].length).toBe(4_000)
    expect(eventRequest({ seq: 1, kind: "brief", text: "😀".repeat(4_000) }, {}).text).toBe("😀".repeat(4_000))
    expect(eventRequest(line({}), { noteCode: "preview_refused" }).noteCode).toBe("preview_refused")
    expect(eventRequest({ seq: 1, kind: "brief", text: 5 }, {})).toEqual({ seq: 1, kind: "brief" })
    expect(eventRequest({ seq: 2, kind: "review", verdict: "ok", gate: "met", ai: 0, q: "A", notes: "N" }, {}).text).toBe(
      "verdict: ok · gate: met · ai: 0 · q: A\nN",
    )
  })

  /** sendEvents over a fake E10 that answers each seq as `answer` says; the saved cursors. */
  const send = async (
    count: number,
    answer: (seq: number) => "ok" | number | { readonly status: number; readonly expectedSeq?: number },
  ) => {
    const run = await folder()
    await writeRun(
      run,
      ".run/events.jsonl",
      lines(...Array.from({ length: count }, (_, i) => ({ seq: i + 1, kind: "brief", text: `t${i + 1}` }))),
    )
    const called: number[] = []
    const saved: number[] = []
    const result = sendEvents({
      folder: run,
      sent: 0,
      call: (job) => job(auth),
      upload: async () => ({ attachmentId: "a", duplicate: false, version: 1 }),
      event: async (_a, body) => {
        called.push(body.seq)
        const out = answer(body.seq)
        if (out !== "ok") {
          if (typeof out === "number") throw new ChatError(out, `events: ${out}`)
          throw new ChatError(out.status, `events: ${out.status}`, undefined, undefined, out.expectedSeq)
        }
        return { duplicate: false, version: 1 }
      },
      save: async (n) => void saved.push(n),
      stopped: () => false,
      warn: () => undefined,
    })
    return { result, called, saved }
  }

  test("a 400 keeps the cursor", async () => {
    const { result, called, saved } = await send(3, (seq) => (seq === 2 ? 400 : "ok"))
    await expect(result).rejects.toMatchObject({ status: 400 })
    expect(called).toEqual([1, 2])
    expect(saved).toEqual([1])
  })

  test("a 409 without a run-state code skips the seq; a gap waits; another 422 is not retried", async () => {
    const skipped = await send(3, (seq) => (seq === 2 ? 409 : "ok"))
    expect(await skipped.result).toBe(3)
    expect(skipped.saved).toEqual([1, 2, 3])
    const gap = await send(3, (seq) => (seq === 2 ? { status: 422, expectedSeq: 2 } : "ok"))
    expect(await gap.result).toBe(1)
    expect(gap.called).toEqual([1, 2])
    expect(gap.saved).toEqual([1])
    const refused = await send(3, (seq) => (seq === 2 ? 422 : "ok"))
    await expect(refused.result).rejects.toMatchObject({ status: 422, expectedSeq: undefined })
    expect(refused.called).toEqual([1, 2])
    expect(refused.saved).toEqual([1])
  })

  test("at most 200 events per run", async () => {
    const { result, called, saved } = await send(201, () => "ok")
    expect(await result).toBe(200)
    expect(called.at(-1)).toBe(200)
    expect(saved.at(-1)).toBe(200)
  })

  test("E10 answers are checked", async () => {
    const answers: unknown[] = []
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        const next = answers.shift()
        return typeof next === "string" ? new Response(next, { status: 200 }) : Response.json(next)
      },
    })
    try {
      const app = new AppToken()
      app.set("token", Date.now() + 3_600_000)
      const store = { get: async () => undefined, set: async () => undefined, delete: async () => undefined }
      const api = new ChatApi(`http://127.0.0.1:${server.port}`, new AccessTokens("http://127.0.0.1:1", store, app))
      const body: EventRequest = { seq: 1, kind: "brief" }
      for (const bad of [
        {},
        null,
        { duplicate: false },
        { duplicate: "no", version: 2 },
        { duplicate: false, version: 1.5 },
        { duplicate: false, version: -1 },
        { duplicate: false, version: "2" },
        { duplicate: false, version: Number.MAX_SAFE_INTEGER + 1 },
        "not json",
      ]) {
        answers.push(bad)
        await expect(api.executorEvent(auth, body)).rejects.toMatchObject({ status: 502 })
      }
      for (const good of [
        { duplicate: false, version: 0 },
        { duplicate: true, version: 2_147_483_647 },
      ]) {
        answers.push({ ...good, extra: 1 })
        expect(await api.executorEvent(auth, body)).toEqual(good)
      }
    } finally {
      server.stop(true)
    }
  })

  test("an error keeps its stable body code and 422 expected sequence", async () => {
    const replies = [
      Response.json({ statusCode: 403, code: NO_PREVIEW_CONSENT_CODE, message: "copy may change" }, { status: 403 }),
      Response.json({ code: "another_code", message: "Forbidden resource" }, { status: 403 }),
      Response.json({ code: [NO_PREVIEW_CONSENT_CODE], message: "Forbidden resource" }, { status: 403 }),
      Response.json({ statusCode: 422, message: "out of order", expectedSeq: 2 }, { status: 422 }),
      Response.json({ message: "out of order", expectedSeq: "2" }, { status: 422 }),
      Response.json({ message: "not preview" }, { status: 422 }),
    ]
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => replies.shift()! })
    try {
      const app = new AppToken()
      app.set("token", Date.now() + 3_600_000)
      const store = { get: async () => undefined, set: async () => undefined, delete: async () => undefined }
      const api = new ChatApi(`http://127.0.0.1:${server.port}`, new AccessTokens("http://127.0.0.1:1", store, app))
      const errors: ChatError[] = []
      for (let i = 0; i < 6; i++)
        errors.push((await api.executorEvent(auth, { seq: 1, kind: "brief" }).catch((e) => e)) as ChatError)
      expect(errors.map((error) => [error.status, error.code, error.expectedSeq])).toEqual([
        [403, NO_PREVIEW_CONSENT_CODE, undefined],
        [403, "another_code", undefined],
        [403, undefined, undefined],
        [422, undefined, 2],
        [422, undefined, undefined],
        [422, undefined, undefined],
      ])
      expect(errors.map(noConsent)).toEqual([true, false, false, false, false, false])
    } finally {
      server.stop(true)
    }
  })
})
