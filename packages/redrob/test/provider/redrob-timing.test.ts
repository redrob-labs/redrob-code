import { describe, expect, test } from "bun:test"
import { forgetConsoleCharLimits, sendConsoleBudgeted } from "@redrob-code/core/plugin/provider/redrob-body-budget"
import { Provider } from "@/provider/provider"

const PROMPT = "secret prompt text"
const BODY = JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: PROMPT }] })
const CONSOLE_ERROR =
  '{"error":{"message":"The conversation is longer than this model accepts (81,920 characters across all messages)."}}'

const sse = (...events: unknown[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream", "x-vercel-id": "icn1::abc" },
  })

describe("console request timing", () => {
  test("logs request timing without content", async () => {
    const lines: Provider.ConsoleTiming[] = []
    const timed = Provider.timeConsoleSend(
      async () =>
        sse(
          { choices: [{ delta: { role: "assistant" } }] },
          { choices: [{ delta: { content: "Hello" } }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] },
        ),
      "ses_1",
      (line) => lines.push(line),
    )

    const response = await sendConsoleBudgeted(BODY, timed.send, undefined, timed.onAttempt)
    expect(await response.text()).toContain("Hello")

    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      session: "ses_1",
      attempt: 1,
      bytes: Buffer.byteLength(BODY),
      budgeted: false,
      cutBytes: 0,
      status: 200,
      requestId: "icn1::abc",
    })
    expect(lines[0]!.headersMs).toBeGreaterThanOrEqual(0)
    expect(lines[0]!.firstDeltaMs).toBeGreaterThanOrEqual(lines[0]!.headersMs!)
    expect(JSON.stringify(lines)).not.toContain(PROMPT)
  })

  test("a re-send logs its own line with attempt 2", async () => {
    const lines: Provider.ConsoleTiming[] = []
    let calls = 0
    const timed = Provider.timeConsoleSend(
      async () => (++calls === 1 ? new Response(CONSOLE_ERROR, { status: 400 }) : sse({ choices: [] })),
      undefined,
      (line) => lines.push(line),
    )
    const big = JSON.stringify({
      model: "redrob-free",
      messages: [
        { role: "user", content: "x".repeat(100_000) },
        { role: "assistant", content: "ok" },
        { role: "user", content: "again" },
      ],
    })

    await (await sendConsoleBudgeted(big, timed.send, undefined, timed.onAttempt)).text()
    forgetConsoleCharLimits()

    expect(lines.map((line) => [line.attempt, line.status, line.budgeted])).toEqual([
      [1, 400, false],
      [2, 200, true],
    ])
    expect(lines[1]!.cutBytes).toBeGreaterThan(0)
    expect(lines[1]!.firstDeltaMs).toBeUndefined()
  })

  test("a failed send logs the error name", async () => {
    const lines: Provider.ConsoleTiming[] = []
    const timed = Provider.timeConsoleSend(
      async () => {
        throw new DOMException("timed out", "TimeoutError")
      },
      "ses_2",
      (line) => lines.push(line),
    )

    await expect(timed.send(BODY)).rejects.toThrow()
    expect(lines).toEqual([expect.objectContaining({ session: "ses_2", attempt: 1, error: "TimeoutError" })])
  })
})
