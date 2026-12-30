import fs from "fs"
import os from "os"
import path from "path"
import { describe, expect, test } from "bun:test"
import { MobileProfile } from "@redrob-code/core/permission/mobile"
import type { BusEvent, DaemonApi } from "../../src/desk/daemon"
import { capabilities, Forwarder, match } from "../../src/desk/forward"

const reply = (body: unknown) =>
  match({ method: "POST", path: "/api/session/ses_a/permission/per_1/reply", body })

describe("desk session folder grant", () => {
  test("forward accepts always reply", async () => {
    for (const value of ["once", "always", "reject"]) expect(reply({ reply: value })).toBeDefined()
    for (const value of ["all", "ALWAYS", 1, undefined]) expect(reply({ reply: value })).toBeUndefined()
    expect((await capabilities()).features).toContain("session-folder-grant")
  })

  test("forward accepts always reply: a deleted session loses its grant", async () => {
    let emit: (event: BusEvent) => void = () => undefined
    const daemon = {
      // Every session still exists, so the start-up sweep removes no skill folder.
      raw: async () => ({ status: 200, body: {} }),
      events: async (listener: (event: BusEvent) => void, signal: AbortSignal) => {
        emit = listener
        await new Promise((resolve) => signal.addEventListener("abort", resolve))
      },
    } as unknown as DaemonApi
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "redrob-desk-grant-"))
    const forwarder = new Forwarder(daemon, async () => undefined, () => undefined)
    try {
      MobileProfile.mark("ses_grant_desk", "edits")
      expect(MobileProfile.grant("ses_grant_desk", root)).toBe(true)
      forwarder.start()
      await Bun.sleep(20)
      emit({ type: "session.deleted", data: { sessionID: "ses_other" } } as BusEvent)
      expect(MobileProfile.grantRoot("ses_grant_desk")).toBeDefined()
      emit({ type: "session.deleted", data: { sessionID: "ses_grant_desk" } } as BusEvent)
      expect(MobileProfile.grantRoot("ses_grant_desk")).toBeUndefined()
    } finally {
      forwarder.stop()
      MobileProfile.unmark("ses_grant_desk")
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
