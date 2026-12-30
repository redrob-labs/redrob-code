import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  forgetConsoleCharLimits,
  sendConsoleBudgeted,
  setConsoleVisionSetting,
  type ConsoleAttempt,
} from "@redrob-code/core/plugin/provider/redrob-body-budget"

const CONSOLE_ERROR =
  '{"error":{"message":"The conversation is longer than this model accepts (81,920 characters across all messages, counting an inline image or audio clip at the size of its payload).","type":"invalid_request_error"}}'

const conversation = (content: string) =>
  JSON.stringify({
    model: "redrob-free",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  })

beforeEach(() => setConsoleVisionSetting(() => undefined))
afterEach(() => forgetConsoleCharLimits())

describe("console send report", () => {
  test("budgeter reports cut bytes", async () => {
    const input = conversation("x".repeat(100_000))
    const attempts: ConsoleAttempt[] = []
    const sent: string[] = []
    await sendConsoleBudgeted(
      input,
      async (text) => {
        sent.push(text)
        return sent.length === 1 ? new Response(CONSOLE_ERROR, { status: 400 }) : new Response("{}")
      },
      undefined,
      (attempt) => attempts.push(attempt),
    )

    const whole = Buffer.byteLength(input)
    expect(attempts).toEqual([
      { attempt: 1, bytes: whole, budgeted: false, cutBytes: 0 },
      {
        attempt: 2,
        bytes: Buffer.byteLength(sent[1]!),
        budgeted: true,
        cutBytes: whole - Buffer.byteLength(sent[1]!),
      },
    ])
    expect(attempts[1]!.cutBytes).toBeGreaterThan(0)
  })

  test("a body that fits is reported as sent whole", async () => {
    const input = conversation("hi")
    const attempts: ConsoleAttempt[] = []
    await sendConsoleBudgeted(
      input,
      async () => new Response("{}"),
      undefined,
      (attempt) => attempts.push(attempt),
    )

    expect(attempts).toEqual([{ attempt: 1, bytes: Buffer.byteLength(input), budgeted: false, cutBytes: 0 }])
  })
})
