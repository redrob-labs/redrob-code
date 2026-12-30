import { describe, expect } from "bun:test"
import { LLM } from "@redrob-code/llm"
import { LLMClient, RequestExecutor, WebSocketExecutor } from "@redrob-code/llm/route"
import { Effect, Layer, Logger } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { ModelV2 } from "@redrob-code/core/model"
import { ProviderV2 } from "@redrob-code/core/provider"
import { SessionRunnerModel } from "@redrob-code/core/session/runner/model"
import { forgetConsoleCharLimits, type ConsoleTiming } from "@redrob-code/core/plugin/provider/redrob-body-budget"
import { it } from "./lib/effect"

const PROMPT = "secret prompt text"
const CONSOLE_ERROR =
  '{"error":{"message":"The conversation is longer than this model accepts (81,920 characters across all messages)."}}'
const SSE = [
  { choices: [{ delta: { role: "assistant" } }] },
  { choices: [{ delta: { content: "Hello" } }] },
  { choices: [{ delta: {}, finish_reason: "stop" }] },
]
  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
  .join("")
  .concat("data: [DONE]\n\n")

const consoleModel = ModelV2.Info.make({
  id: ModelV2.ID.make("redrob-free"),
  providerID: ProviderV2.ID.redrob,
  name: "Redrob Free",
  api: {
    id: ModelV2.ID.make("redrob-free"),
    type: "aisdk",
    package: "@ai-sdk/openai-compatible",
    url: "https://console.test/v1",
  },
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  request: { headers: {}, body: {} },
  variants: [],
  time: { released: 0 },
  cost: [],
  status: "active",
  enabled: true,
  limit: { context: 1_000_000, output: 20 },
})

// Answers each POST with the next response; records what was sent.
const console_ = (responses: Array<() => Response>) => {
  const sent: string[] = []
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie)
        sent.push(yield* Effect.promise(() => web.text()))
        return HttpClientResponse.fromWeb(request, responses[sent.length - 1]!())
      }),
    ),
  )
  const executor = RequestExecutor.layer.pipe(Layer.provide(http))
  return { sent, layer: LLMClient.layer.pipe(Layer.provide(Layer.mergeAll(executor, WebSocketExecutor.layer))) }
}

const timings = (lines: ConsoleTiming[]) =>
  Logger.layer([
    Logger.make(({ message }) => {
      const [text, line] = Array.isArray(message) ? message : [message]
      if (text === "console request timing") lines.push(line as ConsoleTiming)
    }),
  ])

const stream = (prompt: string, server: ReturnType<typeof console_>, lines: ConsoleTiming[]) =>
  Effect.gen(function* () {
    const model = yield* SessionRunnerModel.fromCatalogModel(consoleModel)
    const request = LLM.request({ model, prompt, http: { headers: { "X-Session-Id": "ses_1" } } })
    return yield* LLMClient.generate(request).pipe(Effect.provide(server.layer), Effect.provide(timings(lines)))
  })

describe("V2 console request timing", () => {
  it.effect("logs one timing line per request without content", () =>
    Effect.gen(function* () {
      const lines: ConsoleTiming[] = []
      const server = console_([
        () => new Response(SSE, { headers: { "content-type": "text/event-stream", "x-vercel-id": "icn1::abc" } }),
      ])
      const response = yield* stream(PROMPT, server, lines)

      expect(response.text).toBe("Hello")
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatchObject({
        session: "ses_1",
        attempt: 1,
        bytes: Buffer.byteLength(server.sent[0]!),
        budgeted: false,
        cutBytes: 0,
        status: 200,
        requestId: "icn1::abc",
      })
      expect(lines[0]!.firstDeltaMs).toBeGreaterThanOrEqual(lines[0]!.headersMs!)
      expect(JSON.stringify(lines)).not.toContain(PROMPT)
    }),
  )

  it.effect("a re-send at the reported character limit logs attempt 2 with the bytes cut", () =>
    Effect.gen(function* () {
      const lines: ConsoleTiming[] = []
      const server = console_([
        () => new Response(CONSOLE_ERROR, { status: 400 }),
        () => new Response(SSE, { headers: { "content-type": "text/event-stream" } }),
      ])
      const big = "x".repeat(100_000)
      yield* stream(big, server, lines).pipe(Effect.ensuring(Effect.sync(forgetConsoleCharLimits)))

      expect(lines.map((line) => [line.attempt, line.status, line.budgeted])).toEqual([
        [1, 400, false],
        [2, 200, true],
      ])
      expect(lines[0]!.error).toBe("InvalidRequest")
      expect(lines[1]!.bytes).toBe(Buffer.byteLength(server.sent[1]!))
      expect(lines[1]!.cutBytes).toBeGreaterThan(90_000)
    }),
  )
})
