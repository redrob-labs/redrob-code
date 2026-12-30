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

  test("a field name split across two chunks still counts as the first delta", async () => {
    const lines: Provider.ConsoleTiming[] = []
    const chunks = ['data: {"choices":[{"delta":{"cont', 'ent":"Hello"}}]}\n\n', "data: [DONE]\n\n"]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
        controller.close()
      },
    })
    const timed = Provider.timeConsoleSend(
      async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      "ses_3",
      (line) => lines.push(line),
    )

    expect(await (await timed.send(BODY)).text()).toContain("Hello")
    expect(lines).toHaveLength(1)
    expect(lines[0]!.firstDeltaMs).toBeGreaterThanOrEqual(0)
  })

  test("incomplete SSE lines do not count as output", async () => {
    for (const chunks of [
      ['data: {"choices":[{"delta":{"role":"assistant","content":', "null}}]}\n\n", "data: [DONE]\n\n"],
      ['data: {"choices":[{"delta":{"content":"', '"}}]}\n\n', "data: [DONE]\n\n"],
    ]) {
      const lines: Provider.ConsoleTiming[] = []
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
          controller.close()
        },
      })
      const timed = Provider.timeConsoleSend(
        async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
        "ses_incomplete",
        (line) => lines.push(line),
      )

      await (await timed.send(BODY)).text()
      expect(lines).toHaveLength(1)
      expect(lines[0]!.firstDeltaMs).toBeUndefined()
    }
  })

  test("consumer cancellation logs once and cancels the source", async () => {
    const lines: Provider.ConsoleTiming[] = []
    let sourceCancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'))
      },
      cancel() {
        sourceCancelled = true
      },
    })
    const timed = Provider.timeConsoleSend(
      async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      "ses_cancel",
      (line) => lines.push(line),
    )

    const reader = (await timed.send(BODY)).body!.getReader()
    await reader.read()
    await reader.cancel()

    expect(lines).toEqual([expect.objectContaining({ session: "ses_cancel", status: 200, error: "cancelled" })])
    expect(lines[0]!.firstDeltaMs).toBeUndefined()
    expect(sourceCancelled).toBeTrue()
  })

  test("a body stream that errors after headers logs one line with the error name", async () => {
    const lines: Provider.ConsoleTiming[] = []
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'))
      },
      pull(controller) {
        controller.error(new Error("socket reset"))
      },
    })
    const timed = Provider.timeConsoleSend(
      async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      "ses_4",
      (line) => lines.push(line),
    )

    await expect((await timed.send(BODY)).text()).rejects.toThrow("socket reset")
    expect(lines).toEqual([expect.objectContaining({ session: "ses_4", status: 200, error: "Error" })])
    expect(lines[0]!.firstDeltaMs).toBeUndefined()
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
