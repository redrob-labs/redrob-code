import { afterEach, describe, expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import type { DaemonConnection } from "@redrob-code/channels-core"
import { InstallationVersion } from "@redrob-code/core/installation/version"
import type { DeskRunPayload } from "../../src/desk/executor-contract"
import { decodeMachine, decodeRun, encodeAction, encodeMachine, type MachineFrame } from "../../src/desk/frames"
import { DeskRelay } from "../../src/desk/relay"
import { machine, settingsPath } from "../../src/desk/settings"

// SPEC-P1-P5 v4, section 6.3: `desk.machine` advertises `run-claim/1`; only the relay itself wakes a run
// (`namespace === 'desk.run' && senderId === 'relay'`), for this connection or with no target.
const quiet = { info: () => undefined, warn: () => undefined }
const wake: DeskRunPayload = {
  v: 1,
  runId: "0b3c9f4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f",
  nonce: "n".repeat(43),
  skill: "kbd",
  digest: "a".repeat(64),
}
const bytes = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value))

/** The relay's private parts a frame touches, set to fakes. */
type View = {
  socket: unknown
  ticket: unknown
  executor: { wake: (payload: DeskRunPayload) => Promise<void> }
  api: { raw: (method: string, path: string) => Promise<{ status: number; body: unknown }> }
  onFrame: (socket: unknown, data: ArrayBuffer) => Promise<void>
  machineFrame: () => Promise<MachineFrame>
}

function relay() {
  const view = new DeskRelay({} as DaemonConnection, undefined, quiet) as unknown as View
  const woken: DeskRunPayload[] = []
  const socket = { readyState: 1 }
  view.socket = socket
  view.ticket = { peerId: "me" }
  view.executor = { wake: async (payload) => void woken.push(payload) }
  view.api = { raw: async () => ({ status: 200, body: { data: { ses_1: {} } } }) }
  const frame = (header: { senderId: string; targetId?: string; namespace: string }, payload: Uint8Array) => {
    const data = encodeAction(header, payload)
    return view.onFrame(socket, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer)
  }
  return { view, woken, frame }
}

afterEach(async () => {
  await rm(settingsPath(), { force: true })
})

describe("desk relay runs", () => {
  test("desk.machine advertises the run capability and this build's version", async () => {
    const { view } = relay()
    const self = await machine()
    const sent = await view.machineFrame()
    expect(sent).toMatchObject({ v: 1, machineId: self.id, online: true, sessions: 1 })
    expect(sent.caps).toEqual(["run-claim/1"])
    expect(sent.version).toBe(InstallationVersion)
    expect(decodeMachine(encodeMachine(sent))).toMatchObject({ caps: ["run-claim/1"], version: InstallationVersion })
  })

  test("only a relay-sent desk.run for this connection wakes the executor", async () => {
    const { woken, frame } = relay()
    await frame({ senderId: "relay", namespace: "desk.run" }, bytes(wake))
    await frame({ senderId: "relay", targetId: "me", namespace: "desk.run" }, bytes(wake))
    expect(woken).toEqual([wake, wake])

    woken.length = 0
    await frame({ senderId: "phone_1", namespace: "desk.run" }, bytes(wake))
    await frame({ senderId: "me", namespace: "desk.run" }, bytes(wake))
    await frame({ senderId: "relay", targetId: "other", namespace: "desk.run" }, bytes(wake))
    await frame({ senderId: "relay", namespace: "desk.msg.run" }, bytes(wake))
    for (const bad of [
      "not json",
      { ...wake, v: 2 },
      { ...wake, nonce: "short" },
      { ...wake, runId: "../x" },
      { ...wake, digest: "A".repeat(64) },
      { ...wake, skill: "" },
      { ...wake, skill: "s".repeat(121) },
      { ...wake, pad: "x".repeat(5000) },
    ])
      await frame({ senderId: "relay", namespace: "desk.run" }, bytes(bad))
    expect(woken).toEqual([])
  })

  test("decodeRun keeps only the wake fields", () => {
    expect(decodeRun(bytes({ ...wake, extra: "dropped" }))).toEqual(wake)
    expect(decodeRun(bytes({ ...wake, digest: undefined }))).toBeNull()
  })
})
