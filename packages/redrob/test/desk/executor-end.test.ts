import { afterEach, describe, expect, test } from "bun:test"
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  ExecutorRunner,
  ended,
  executorPath,
  type ExecutorDaemon,
  type InstalledPackage,
} from "../../src/desk/executor"
import {
  BUILD_CAPPED_TEXT,
  PACKAGE_UNAVAILABLE_TEXT,
  REPLY_MISSING_TEXT,
  RUN_CAPABILITY,
  type ClaimRequest,
  type ClaimResult,
  type ExecutorAuth,
  type FinishRequest,
  type UploadFile,
} from "../../src/desk/executor-contract"
import { readCapped, runFile, runnerEnd, runnerState, shareList } from "../../src/desk/run-events"
import { machine, settingsPath } from "../../src/desk/settings"

const quiet = { info: () => undefined, warn: () => undefined }
const RUN = "0b3c9f4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f"
const DIGEST = "a".repeat(64)
const OTHER = "b".repeat(64)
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
  limits: { maxFiles: 12, maxFileBytes: 10485760, maxBytes: 62914560, maxScriptRuns: 60, lifetimeMinutes: 60 },
}

const installed: InstalledPackage = { root: tmpdir(), digest: DIGEST, version: "1.0.0" }

function fakeChat() {
  const calls: string[] = []
  const claims: ClaimRequest[] = []
  const finishes: FinishRequest[] = []
  const uploads: UploadFile[] = []
  const chat = {
    executorClaim: async (_id: string, body: ClaimRequest) => {
      calls.push("claim")
      claims.push(body)
      return claim
    },
    executorInputUrl: async () => ({ url: "", expiresIn: 0 }),
    executorProgress: async (auth: ExecutorAuth, body: { stage: string }) => {
      calls.push(`beat ${body.stage}`)
      return { status: "running" as const, version: auth.version + 1, cancelRequested: false, leaseUntil: null }
    },
    executorUpload: async (auth: ExecutorAuth, file: UploadFile) => {
      calls.push(`upload ${file.name}`)
      uploads.push(file)
      return { attachmentId: `att-${file.engineAttachmentId}`, duplicate: false, version: auth.version + 1 }
    },
    executorEvent: async (auth: ExecutorAuth) => ({ duplicate: false, version: auth.version + 1 }),
    executorFinish: async (_auth: ExecutorAuth, body: FinishRequest) => {
      calls.push(`finish ${body.status}`)
      finishes.push(body)
    },
  }
  return { chat, calls, claims, finishes, uploads }
}

/**
 * An engine whose session runs one turn: `onPrompt` gets the run folder (the runner writes its files there),
 * then the session goes idle with the model's last message as `modelText`.
 */
function fakeDaemon(calls: string[], onPrompt: (folder: string) => Promise<void>, modelText = "model said this") {
  let folder = ""
  let running = true
  const daemon: ExecutorDaemon = {
    raw: (async (method: string, p: string) => {
      if (method === "POST" && p.startsWith("/session?directory=")) {
        calls.push("create")
        folder = decodeURIComponent(p.slice("/session?directory=".length))
        return { status: 200, body: { id: "ses_run" } }
      }
      if (p.endsWith("/prompt")) {
        await onPrompt(folder)
        running = false
        return { status: 200, body: {} }
      }
      if (p.endsWith("/interrupt")) {
        calls.push("interrupt")
        running = false
        return { status: 204 }
      }
      if (p === "/api/session/active") return { status: 200, body: { data: running ? { ses_run: {} } : {} } }
      if (p.endsWith("/context"))
        return {
          status: 200,
          body: { data: [{ type: "assistant", time: { completed: 1 }, content: [{ type: "text", text: modelText }] }] },
        }
      return { status: 404 }
    }) as ExecutorDaemon["raw"],
  }
  return daemon
}

let root = ""
async function runner(
  chat: ReturnType<typeof fakeChat>["chat"],
  daemon: ExecutorDaemon,
  pkg: InstalledPackage | undefined = installed,
) {
  root = await mkdtemp(path.join(tmpdir(), "exec-"))
  let refreshed = 0
  const r = new ExecutorRunner(chat, daemon, quiet, {
    pollMs: 1,
    beatMs: 1_000,
    installed: async () => pkg,
    runRoot: async () => root,
    refresh: async () => void refreshed++,
    preload: async () => true,
    attachments: () => [
      {
        sessionID: "ses_run",
        id: "ann",
        name: "announced.txt",
        mime: "text/plain",
        size: 1,
        source: "share",
        path: "",
      },
    ],
  })
  return { r, refreshed: () => refreshed }
}

const journal = async () => JSON.parse(await readFile(executorPath(), "utf8")) as { runs: Record<string, unknown> }

async function wakeAndSettle(r: ExecutorRunner, digest = DIGEST) {
  await r.wake({ v: 1, runId: RUN, nonce: NONCE, skill: "kbd", digest })
  await Promise.all([...r.running])
}

/** The runner's end files in `folder`: state, reply.md (unless null) and share.json. */
async function runnerFiles(folder: string, stage: string, reply: string | null, share: unknown) {
  await mkdir(path.join(folder, ".run"), { recursive: true })
  await writeFile(path.join(folder, ".run", "state.json"), JSON.stringify({ stage, counts: { pages: 5 } }))
  if (reply !== null) await writeFile(path.join(folder, "reply.md"), reply)
  await writeFile(path.join(folder, ".run", "share.json"), JSON.stringify(share))
}

afterEach(async () => {
  await rm(executorPath(), { force: true })
  await rm(settingsPath(), { force: true })
  if (root) await rm(root, { recursive: true, force: true })
})

describe("executor end at the runner's finish (PROGRAM-v5 C2)", () => {
  test("finish: reply.md is the text, share.json names the files, the model's last text is ignored", async () => {
    await machine()
    const server = fakeChat()
    const daemon = fakeDaemon(server.calls, async (folder) => {
      await writeFile(path.join(folder, "out.docx"), "PK-bytes")
      await writeFile(path.join(folder, "report.md"), "# report")
      await runnerFiles(folder, "finish", "out.docx 파일을 만들었습니다.\n", ["out.docx", "report.md"])
    })
    const { r } = await runner(server.chat, daemon)
    await wakeAndSettle(r)
    expect(server.finishes).toEqual([
      {
        completionVersion: 1,
        status: "done",
        text: "out.docx 파일을 만들었습니다.",
        files: ["att-share:1", "att-share:2"],
      },
    ])
    expect(server.uploads.map((u) => u.name)).toEqual(["out.docx", "report.md"])
    expect(server.calls).not.toContain("upload announced.txt")
    expect(server.calls).not.toContain("interrupt")
    expect((await journal()).runs).toEqual({})
  })

  test("capped: the run fails with the report; its files still go up", async () => {
    await machine()
    const server = fakeChat()
    const daemon = fakeDaemon(server.calls, async (folder) => {
      await writeFile(path.join(folder, "report.md"), "# failed")
      await runnerFiles(folder, "capped", "build cap: 3 failed builds", { files: ["report.md"] })
    })
    const { r } = await runner(server.chat, daemon)
    await wakeAndSettle(r)
    expect(server.finishes).toEqual([
      {
        completionVersion: 1,
        status: "failed",
        text: "build cap: 3 failed builds",
        error: "build cap: 3 failed builds",
        files: ["att-share:1"],
      },
    ])
  })

  test("the beat state accepts the capped stage", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "cap-"))
    try {
      await runnerFiles(folder, "capped", null, [])
      expect(await runnerState(folder)).toEqual({ stage: "capped", counts: { pages: 5 } })
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  test("share.json paths outside the run folder or through a link are omitted, not uploaded", async () => {
    await machine()
    const server = fakeChat()
    const outside = await mkdtemp(path.join(tmpdir(), "outside-"))
    await writeFile(path.join(outside, "secret.txt"), "no")
    const daemon = fakeDaemon(server.calls, async (folder) => {
      await writeFile(path.join(folder, "out.docx"), "PK-bytes")
      await symlink(path.join(outside, "secret.txt"), path.join(folder, "linked.txt"))
      await link(path.join(outside, "secret.txt"), path.join(folder, "hardlinked.txt"))
      await symlink(outside, path.join(folder, "joined"), "junction")
      await runnerFiles(folder, "finish", "done", [
        path.join(folder, "out.docx"),
        "../" + path.basename(outside) + "/secret.txt",
        path.join(outside, "secret.txt"),
        "linked.txt",
        "hardlinked.txt",
        "joined/secret.txt",
        "missing.md",
      ])
    })
    const { r } = await runner(server.chat, daemon)
    await wakeAndSettle(r)
    await rm(outside, { recursive: true, force: true })
    expect(server.uploads.map((u) => u.name)).toEqual(["out.docx"])
    const finish = server.finishes[0]!
    expect(finish.files).toEqual(["att-share:1"])
    expect(finish.omitted?.map((o) => o.name).sort()).toEqual([
      "hardlinked.txt",
      "linked.txt",
      "missing.md",
      "secret.txt",
      "secret.txt",
      "secret.txt",
    ])
    expect(finish.omitted?.find((o) => o.name === "linked.txt")?.reason).toBe("a link")
    expect(finish.omitted?.find((o) => o.name === "hardlinked.txt")?.reason).toBe("a hard link")
    expect(finish.omitted?.filter((o) => o.reason === "a link")).toHaveLength(2)
  })

  test("a share.json file swapped for a link after the list was read is omitted, not uploaded", async () => {
    await machine()
    const outside = await mkdtemp(path.join(tmpdir(), "outside-"))
    await writeFile(path.join(outside, "secret.txt"), "outside-secret")
    const server = fakeChat()
    let folder = ""
    const upload = server.chat.executorUpload
    server.chat.executorUpload = async (auth, file) => {
      // The first upload is in flight: b.txt, already listed, becomes a link to a file outside the run folder.
      if (file.name === "a.txt") {
        await rm(path.join(folder, "b.txt"))
        await symlink(path.join(outside, "secret.txt"), path.join(folder, "b.txt"))
      }
      return upload(auth, file)
    }
    const daemon = fakeDaemon(server.calls, async (at) => {
      folder = at
      await writeFile(path.join(at, "a.txt"), "a")
      await writeFile(path.join(at, "b.txt"), "b")
      await runnerFiles(at, "finish", "done", ["a.txt", "b.txt"])
    })
    const { r } = await runner(server.chat, daemon)
    await wakeAndSettle(r)
    await rm(outside, { recursive: true, force: true })
    expect(server.uploads.map((u) => u.name)).toEqual(["a.txt"])
    expect(server.finishes[0]!.omitted).toEqual([{ name: "b.txt", reason: "a link" }])
  })

  test("an unreadable share.json is reported as omitted", async () => {
    await machine()
    const server = fakeChat()
    const daemon = fakeDaemon(server.calls, async (folder) => {
      await runnerFiles(folder, "finish", "done", [])
      await writeFile(path.join(folder, ".run", "share.json"), "not json")
    })
    const { r } = await runner(server.chat, daemon)
    await wakeAndSettle(r)
    expect(server.finishes[0]!.omitted).toEqual([{ name: "share.json", reason: "unreadable" }])
  })

  test("a run file read refuses a file other than the one the path rule checked", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "swap-"))
    const outside = await mkdtemp(path.join(tmpdir(), "outside-"))
    try {
      await writeFile(path.join(folder, "a.txt"), "inside")
      await writeFile(path.join(outside, "secret.txt"), "outside-secret")
      const found = await runFile(folder, "a.txt")
      if ("refused" in found) throw new Error(found.refused)
      await rm(found.file)
      await symlink(path.join(outside, "secret.txt"), found.file)
      const read = await readCapped(found.file, 1000, found.id).catch((error: Error) => error.message)
      expect(read).toBe("the file changed")
    } finally {
      await rm(folder, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  test("a hard link to a file outside the run folder is refused", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "hardlink-"))
    const outside = await mkdtemp(path.join(tmpdir(), "outside-"))
    try {
      await writeFile(path.join(outside, "secret.txt"), "outside-secret")
      await link(path.join(outside, "secret.txt"), path.join(folder, "out.txt"))
      const found = await runFile(folder, "out.txt")
      if ("refused" in found) throw new Error(found.refused)
      const read = await readCapped(found.file, 1000, found.id).catch((error: Error) => error.message)
      expect(read).toBe("a hard link")
    } finally {
      await rm(folder, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  test("a session that ends without a runner end keeps the model's text and announced files", async () => {
    await machine()
    const server = fakeChat()
    const daemon = fakeDaemon(server.calls, async (folder) => {
      await mkdir(path.join(folder, ".run"), { recursive: true })
      await writeFile(path.join(folder, ".run", "state.json"), JSON.stringify({ stage: "review" }))
    })
    const { r } = await runner(server.chat, daemon)
    await wakeAndSettle(r)
    expect(server.finishes[0]).toMatchObject({ status: "done", text: "model said this" })
    expect(server.finishes[0]!.omitted?.[0]?.name).toBe("announced.txt")
  })
})

describe("package missing at wake (PROGRAM-v5 C3)", () => {
  test("after one refresh the run is claimed and failed as package_unavailable", async () => {
    await machine()
    const server = fakeChat()
    const daemon = fakeDaemon(server.calls, async () => undefined)
    const { r, refreshed } = await runner(server.chat, daemon, { ...installed, digest: OTHER })
    await wakeAndSettle(r)
    expect(refreshed()).toBe(1)
    expect(server.claims).toEqual([
      {
        nonce: NONCE,
        machineId: (await machine()).id,
        packageDigest: DIGEST,
        engineVersion: expect.any(String),
        caps: [RUN_CAPABILITY],
      },
    ])
    expect(server.calls).toEqual(["claim", "finish failed"])
    expect(server.finishes).toEqual([
      { completionVersion: 1, status: "failed", error: PACKAGE_UNAVAILABLE_TEXT },
    ])
    expect((await journal()).runs).toEqual({})
  })

  test("the engine advertises run-claim/2", () => {
    expect(RUN_CAPABILITY).toBe("run-claim/2")
  })
})

describe("runner end readers", () => {
  test("ended: finish without reply.md fails; capped without a report uses the fixed text", () => {
    expect(ended({ stage: "finish", text: "hi" })).toEqual({ status: "done", text: "hi", runner: true })
    expect(ended({ stage: "finish" })).toEqual({ status: "failed", error: REPLY_MISSING_TEXT, runner: true })
    expect(ended({ stage: "capped" })).toEqual({ status: "failed", error: BUILD_CAPPED_TEXT, runner: true })
  })

  test("runnerEnd and shareList read only the end stages and tolerate both share shapes", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "end-"))
    try {
      await runnerFiles(folder, "build", "x", ["a"])
      expect(await runnerEnd(folder, 1000)).toBeUndefined()
      await runnerFiles(folder, "finish", "  reply  ", { files: ["a", 3, ""] })
      expect(await runnerEnd(folder, 1000)).toEqual({ stage: "finish", text: "reply" })
      await writeFile(path.join(folder, "reply.md"), "가나다라마")
      expect(await runnerEnd(folder, 7)).toEqual({ stage: "finish", text: "가나" })
      expect(await shareList(folder)).toEqual(["a"])
      await rm(path.join(folder, ".run", "share.json"))
      expect(await shareList(folder)).toBeUndefined()
      await writeFile(path.join(folder, ".run", "share.json"), "x".repeat(64 * 1024 + 1))
      expect(await shareList(folder)).toBeUndefined()
      await writeFile(path.join(folder, ".run", "share.json"), "not json")
      expect(await shareList(folder)).toBeUndefined()
      await writeFile(path.join(folder, ".run", "share.json"), JSON.stringify([path.join(folder, "sub", "b.docx")]))
      expect(await shareList(folder)).toEqual([path.join("sub", "b.docx")])
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })
})
