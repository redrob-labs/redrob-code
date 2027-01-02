import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { REPLY_MISSING_TEXT } from "../../src/desk/executor-contract"
import { machine } from "../../src/desk/settings"
import { cleanup, fakeChat, fakeDaemon, runner, wakeAndSettle } from "./executor-fake"

/** PROGRAM-v6 A3 E3: a staged run ends at the runner's finish, before the model's next request. */

let root = ""
afterEach(() => cleanup(root))

/** The runner's end files in `folder`: state, reply.md (unless null) and share.json (raw text when a string). */
async function runnerFiles(folder: string, stage: string, reply: string | null, share: unknown) {
  await mkdir(path.join(folder, ".run"), { recursive: true })
  await writeFile(path.join(folder, ".run", "state.json"), JSON.stringify({ stage, counts: { pages: 5 } }))
  if (reply !== null) await writeFile(path.join(folder, "reply.md"), reply)
  await writeFile(
    path.join(folder, ".run", "share.json"),
    typeof share === "string" ? share : JSON.stringify(share),
  )
}

const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe("executor stop at finish (PROGRAM-v6 E3)", () => {
  test("finish while the model is still going: one interrupt, reply.md is the text, share.json names the files", async () => {
    await machine()
    const server = fakeChat()
    const { daemon, session } = fakeDaemon(
      server.calls,
      async (folder) => {
        await writeFile(path.join(folder, "out.docx"), "PK-bytes")
        await runnerFiles(folder, "finish", "문서를 만들었어요.", ["out.docx"])
      },
      { hold: true },
    )
    const made = await runner(server.chat, daemon)
    root = made.root
    await wakeAndSettle(made.r)
    expect(session.interrupts).toBe(1)
    expect(server.finishes).toEqual([
      { completionVersion: 1, status: "done", text: "문서를 만들었어요.", files: ["att-share:1"] },
    ])
    expect(server.uploads.map((u) => u.name)).toEqual(["out.docx"])
  })

  test("capped with a report ends the run failed with that text", async () => {
    await machine()
    const server = fakeChat()
    const { daemon, session } = fakeDaemon(
      server.calls,
      async (folder) => {
        await writeFile(path.join(folder, "report.md"), "# failed")
        await runnerFiles(folder, "capped", "build cap: 3 failed builds", { files: ["report.md"] })
      },
      { hold: true },
    )
    const made = await runner(server.chat, daemon)
    root = made.root
    await wakeAndSettle(made.r)
    expect(session.interrupts).toBe(1)
    expect(server.finishes[0]).toEqual({
      completionVersion: 1,
      status: "failed",
      text: "build cap: 3 failed builds",
      error: "build cap: 3 failed builds",
      files: ["att-share:1"],
    })
  })

  test("a missing reply.md does not interrupt; the idle session ends the run as today", async () => {
    await machine()
    const server = fakeChat()
    const { daemon, session } = fakeDaemon(server.calls, async (folder) => {
      await runnerFiles(folder, "finish", null, [])
      await settle(30)
    })
    const made = await runner(server.chat, daemon)
    root = made.root
    await wakeAndSettle(made.r)
    expect(session.interrupts).toBe(0)
    expect(server.finishes[0]).toMatchObject({ status: "failed", error: REPLY_MISSING_TEXT })
  })

  test("a malformed share.json does not interrupt; the idle session ends the run as today", async () => {
    await machine()
    const server = fakeChat()
    const { daemon, session } = fakeDaemon(server.calls, async (folder) => {
      await runnerFiles(folder, "finish", "done", "not json")
      await settle(30)
    })
    const made = await runner(server.chat, daemon)
    root = made.root
    await wakeAndSettle(made.r)
    expect(session.interrupts).toBe(0)
    expect(server.finishes[0]).toMatchObject({
      status: "done",
      text: "done",
      omitted: [{ name: "share.json", reason: "unreadable" }],
    })
  })

  test("a stage before the end does not interrupt", async () => {
    await machine()
    const server = fakeChat()
    const { daemon, session } = fakeDaemon(server.calls, async (folder) => {
      await runnerFiles(folder, "review", "draft", [])
      await settle(30)
    })
    const made = await runner(server.chat, daemon)
    root = made.root
    await wakeAndSettle(made.r)
    expect(session.interrupts).toBe(0)
    expect(server.finishes[0]).toMatchObject({ status: "done", text: "model said this" })
  })

  test("an interrupt that does not confirm is sent once; later ticks keep today's path", async () => {
    await machine()
    const server = fakeChat()
    const { daemon, session } = fakeDaemon(
      server.calls,
      async (folder) => {
        await runnerFiles(folder, "finish", "done", [])
        // The session stays active past the interrupt wait (200 ms), then goes idle on its own.
        await settle(600)
      },
      { interruptStops: false },
    )
    const made = await runner(server.chat, daemon)
    root = made.root
    await wakeAndSettle(made.r)
    expect(session.interrupts).toBe(1)
    expect(server.finishes[0]).toMatchObject({ status: "done", text: "done" })
  })

  test("a finish seen on an already idle session ends the run without a second interrupt", async () => {
    await machine()
    const server = fakeChat()
    const { daemon, session } = fakeDaemon(server.calls, async (folder) => {
      await runnerFiles(folder, "finish", "done", [])
    })
    const made = await runner(server.chat, daemon)
    root = made.root
    await wakeAndSettle(made.r)
    expect(session.interrupts).toBeLessThanOrEqual(1)
    expect(server.finishes[0]).toMatchObject({ status: "done", text: "done" })
  })
})
