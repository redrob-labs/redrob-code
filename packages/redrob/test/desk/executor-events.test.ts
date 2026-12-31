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
} from "../../src/desk/executor-contract"
import { sendEvents, serial, type UploadFile } from "../../src/desk/run-events"
import { machine, settingsPath } from "../../src/desk/settings"

const quiet = { info: () => undefined, warn: () => undefined }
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
async function runOnce(chat: ReturnType<typeof fakeChat>["chat"], engine: ExecutorDaemon, pollMs = 1) {
  const root = await mkdtemp(path.join(tmpdir(), "exec-events-"))
  roots.push(root)
  const r = new ExecutorRunner(chat, engine, quiet, {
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
    await runOnce(
      server.chat,
      daemon({
        onPrompt: async (folder) => {
          await writeRun(folder, "png/p01.png", PNG)
          await writeRun(folder, "png/big.png", new Uint8Array(1_572_865).fill(0x89))
          await writeRun(folder, "png/text.png", "not an image")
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
            ),
          )
        },
      }),
    )
    // Only the plain in-folder files are uploaded; every other line goes out without a file and with a note.
    expect(server.uploads.map((file) => [file.engineAttachmentId, file.purpose, file.name])).toEqual([
      ["preview:1", "preview", "p01.png"],
      ["preview:8", "preview", "p01.png"],
    ])
    expect(server.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    for (const event of server.events) {
      if (event.seq === 1 || event.seq === 8) {
        expect(event.attachmentId).toBe(`att-preview:${event.seq}`)
        expect(event.note).toBeUndefined()
      } else {
        expect(event.attachmentId).toBeUndefined()
        expect(event.note).toStartWith("preview not sent: ")
      }
    }
    expect(server.events.find((event) => event.seq === 5)?.note).toBe("preview not sent: too large")
    expect(server.events.find((event) => event.seq === 6)?.note).toBe("preview not sent: not a PNG, JPEG or WebP image")
    expect(server.events.find((event) => event.seq === 4)?.note).toBe("preview not sent: a link")
    // Every event is in before the finish.
    expect(server.calls.indexOf("finish done")).toBeGreaterThan(server.calls.indexOf("event 9"))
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
      const consent = () => new ChatError(403, "NO_PREVIEW_CONSENT")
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
})
