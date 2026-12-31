import { afterEach, describe, expect } from "bun:test"
import { gunzipSync } from "node:zlib"
import { InvalidRequestReason, LLM, LLMError, Message } from "@redrob-code/llm"
import { LLMClient, RequestExecutor, WebSocketExecutor } from "@redrob-code/llm/route"
import { Effect, Exit, Layer, Logger } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { ModelV2 } from "@redrob-code/core/model"
import { forgetConsoleCharLimits } from "@redrob-code/core/plugin/provider/redrob-body-budget"
import { ProviderV2 } from "@redrob-code/core/provider"
import { CONSOLE_GZIP_MIN_BYTES, SessionRunnerModel } from "@redrob-code/core/session/runner/model"
import { it } from "./lib/effect"

/** One request as the console saw it: its headers and the JSON text after inflating. */
interface Seen {
  readonly encoding: string | null
  readonly wireBytes: number
  readonly json: string
}

type Reply = (seen: Seen) => Response

const SSE = { "content-type": "text/event-stream" }

const sse = (...chunks: object[]) =>
  [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), "data: [DONE]\n\n"].join("")

const hello = () =>
  new Response(
    sse(
      { id: "c1", choices: [{ delta: { role: "assistant", content: "Hello" }, finish_reason: null }], usage: null },
      { id: "c1", choices: [{ delta: {}, finish_reason: "stop" }], usage: null },
    ),
    { headers: SSE },
  )

const json = (status: number, body: object | string) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })

/** A console stand-in: records every request and answers with the next scripted reply. */
const consoleServer = (replies: Reply[]) => {
  const seen: Seen[] = []
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie)
      const raw = new Uint8Array(yield* Effect.promise(() => web.arrayBuffer()))
      const encoding = web.headers.get("content-encoding")
      const text = new TextDecoder().decode(encoding === "gzip" ? gunzipSync(raw) : raw)
      const entry = { encoding, wireBytes: raw.byteLength, json: text }
      seen.push(entry)
      const reply = replies[Math.min(seen.length - 1, replies.length - 1)]!
      return HttpClientResponse.fromWeb(request, reply(entry))
    }),
  )
  const executor = RequestExecutor.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client)))
  const deps = Layer.mergeAll(executor, WebSocketExecutor.layer)
  return { seen, layer: Layer.mergeAll(deps, LLMClient.layer.pipe(Layer.provide(deps))) }
}

const catalogModel = (providerID: ProviderV2.ID) =>
  ModelV2.Info.make({
    id: ModelV2.ID.make("claude-opus-5-5"),
    providerID,
    name: "Opus",
    api: {
      id: ModelV2.ID.make("claude-opus-5-5"),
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
    limit: { context: 1_000_000, output: 1_000 },
  })

const big = (label: string, chars: number) => `${label} `.repeat(Math.ceil(chars / (label.length + 1))).slice(0, chars)

/** Sends one streamed request through the catalog model and returns its text. */
const send = (
  server: ReturnType<typeof consoleServer>,
  input: { providerID?: ProviderV2.ID; prompt?: string; messages?: Message[] } = {},
) =>
  Effect.gen(function* () {
    const model = yield* SessionRunnerModel.fromCatalogModel(catalogModel(input.providerID ?? ProviderV2.ID.redrob))
    const request = LLM.request({
      model,
      system: "You are concise.",
      ...(input.messages ? { messages: input.messages } : { prompt: input.prompt ?? big("hello", 40_000) }),
    })
    return yield* LLMClient.generate(request).pipe(Effect.provide(server.layer))
  })

const refused415 = () =>
  json(415, { error: { message: 'unsupported content encoding "gzip"', type: "invalid_request_error" } })
// What the console's OpenAI error filter returns when body-parser reads raw gzip bytes.
const parseFailed = () =>
  json(400, {
    error: {
      message: 'Unexpected token \u001f, "\u001f\ufffd\b" is not valid JSON',
      type: "invalid_request_error",
      param: null,
      code: null,
    },
  })

const characterLimit = (limit: number) =>
  json(400, {
    error: {
      message: `The conversation is longer than this model accepts (${limit.toLocaleString("en-US")} characters across all messages, counting an inline image or audio clip at the size of its payload).`,
      type: "invalid_request_error",
      param: "messages",
      code: null,
    },
  })

/** Runs `effect` with a logger that keeps the fields of every "console request timing" line. */
const withTimings = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const timings: Record<string, unknown>[] = []
  const logger = Logger.make(({ message }) => {
    const [text, fields] = Array.isArray(message) ? message : [message]
    if (text === "console request timing") timings.push(fields as Record<string, unknown>)
  })
  return effect.pipe(
    Effect.provide(Logger.layer([logger])),
    Effect.map((value) => ({ value, timings })),
  )
}

afterEach(() => forgetConsoleCharLimits())

describe("console request gzip", () => {
  it.effect("sends a large body gzipped and streams the 200", () =>
    Effect.gen(function* () {
      const server = consoleServer([hello])
      const response = yield* send(server)
      expect(response.text).toBe("Hello")
      expect(server.seen).toHaveLength(1)
      expect(server.seen[0]!.encoding).toBe("gzip")
      expect(server.seen[0]!.wireBytes).toBeLessThan(Buffer.byteLength(server.seen[0]!.json) / 4)
      expect(JSON.parse(server.seen[0]!.json)).toMatchObject({ model: "claude-opus-5-5", stream: true })
    }),
  )

  it.effect("re-sends plain once after 415", () =>
    Effect.gen(function* () {
      const server = consoleServer([refused415, hello])
      const response = yield* send(server)
      expect(response.text).toBe("Hello")
      expect(server.seen.map((item) => item.encoding)).toEqual(["gzip", null])
      expect(server.seen[1]!.json).toBe(server.seen[0]!.json)
    }),
  )

  it.effect("re-sends plain once after a parse-failed 400", () =>
    Effect.gen(function* () {
      const server = consoleServer([parseFailed, hello])
      const response = yield* send(server)
      expect(response.text).toBe("Hello")
      expect(server.seen.map((item) => item.encoding)).toEqual(["gzip", null])
    }),
  )

  it.effect("accepts body-parser's own entity.parse.failed body", () =>
    Effect.gen(function* () {
      const server = consoleServer([
        () => json(400, { type: "entity.parse.failed", message: "Unexpected token" }),
        hello,
      ])
      expect((yield* send(server)).text).toBe("Hello")
      expect(server.seen.map((item) => item.encoding)).toEqual(["gzip", null])
    }),
  )

  it.effect("a refusal followed by a plain failure surfaces that failure without a third send", () =>
    Effect.gen(function* () {
      const server = consoleServer([refused415, () => json(415, { error: { message: "still no" } })])
      const exit = yield* send(server).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(server.seen.map((item) => item.encoding)).toEqual(["gzip", null])
    }),
  )

  it.effect("an ordinary 400 is not taken for a refusal", () =>
    Effect.gen(function* () {
      const server = consoleServer([() => json(400, { error: { message: "model is required" } }), hello])
      const exit = yield* send(server).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(server.seen).toHaveLength(1)
    }),
  )

  it.effect("does not fall back once the stream has started", () =>
    Effect.gen(function* () {
      const server = consoleServer([
        () => {
          const encoder = new TextEncoder()
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  sse({ id: "c1", choices: [{ delta: { content: "Hel" }, finish_reason: null }], usage: null }).replace(
                    "data: [DONE]\n\n",
                    "",
                  ),
                ),
              )
              controller.error(
                new LLMError({
                  module: "test",
                  method: "stream",
                  reason: new InvalidRequestReason({
                    message: "unsupported content encoding",
                    http: {
                      request: { method: "POST", url: "https://console.test/v1", headers: {} },
                      response: { status: 415, headers: {} },
                    },
                  }),
                }),
              )
            },
          })
          return new Response(stream, { headers: SSE })
        },
        hello,
      ])
      const exit = yield* send(server).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(server.seen).toHaveLength(1)
    }),
  )

  it.effect("sends a small body plain", () =>
    Effect.gen(function* () {
      const server = consoleServer([hello])
      yield* send(server, { prompt: "Say hello." })
      expect(server.seen[0]!.encoding).toBeNull()
      expect(Buffer.byteLength(server.seen[0]!.json)).toBeLessThan(CONSOLE_GZIP_MIN_BYTES)
    }),
  )

  it.effect("keeps the character-limit re-send: budgeted to the reported limit, still gzipped", () =>
    Effect.gen(function* () {
      const limit = 30_000
      const server = consoleServer([
        () =>
          json(400, {
            error: {
              message: `The conversation is longer than this model accepts (${limit.toLocaleString("en-US")} characters across all messages, counting an inline image or audio clip at the size of its payload).`,
              type: "invalid_request_error",
              param: "messages",
              code: null,
            },
          }),
        hello,
      ])
      const messages = Array.from({ length: 12 }, (_, index) =>
        index % 2 === 0
          ? Message.user(big(`question${index}`, 6_000))
          : Message.assistant(big(`answer${index}`, 6_000)),
      )
      const response = yield* send(server, { messages: [...messages, Message.user("Now say hello.")] })
      expect(response.text).toBe("Hello")
      expect(server.seen).toHaveLength(2)
      expect(server.seen.map((item) => item.encoding)).toEqual(["gzip", "gzip"])
      expect(server.seen[1]!.json.length).toBeLessThan(server.seen[0]!.json.length)
    }),
  )

  it.effect("stops after one re-budgeted resend when the console lowers its limit again", () =>
    Effect.gen(function* () {
      const server = consoleServer([
        () => characterLimit(40_000),
        () => characterLimit(30_000),
        () => characterLimit(20_000),
      ])
      const exit = yield* send(server, { prompt: big("limit", 80_000) }).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(server.seen).toHaveLength(2)
    }),
  )

  it.effect("stops after one plain re-budgeted resend when gzip was refused first", () =>
    Effect.gen(function* () {
      const server = consoleServer([
        refused415,
        () => characterLimit(40_000),
        () => characterLimit(30_000),
        () => characterLimit(20_000),
      ])
      const exit = yield* send(server, { prompt: big("limit", 80_000) }).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(server.seen.map((item) => item.encoding)).toEqual(["gzip", null, null])
    }),
  )

  it.effect("keeps a character-limit re-send plain after gzip was refused", () =>
    Effect.gen(function* () {
      const limit = 30_000
      const characterLimit = () =>
        json(400, {
          error: {
            message: `The conversation is longer than this model accepts (${limit.toLocaleString("en-US")} characters across all messages, counting an inline image or audio clip at the size of its payload).`,
            type: "invalid_request_error",
            param: "messages",
            code: null,
          },
        })
      const server = consoleServer([refused415, characterLimit, hello])
      const messages = Array.from({ length: 12 }, (_, index) =>
        index % 2 === 0
          ? Message.user(big(`question${index}`, 6_000))
          : Message.assistant(big(`answer${index}`, 6_000)),
      )
      const response = yield* send(server, { messages: [...messages, Message.user("Now say hello.")] })
      expect(response.text).toBe("Hello")
      expect(server.seen.map((item) => item.encoding)).toEqual(["gzip", null, null])
      expect(server.seen[2]!.json.length).toBeLessThan(server.seen[1]!.json.length)
    }),
  )

  it.effect("logs plain bytes, wire bytes and encoding for a gzip send", () =>
    Effect.gen(function* () {
      const server = consoleServer([hello])
      const { timings } = yield* withTimings(send(server))
      expect(timings).toHaveLength(1)
      expect(timings[0]).toMatchObject({
        attempt: 1,
        bytes: Buffer.byteLength(server.seen[0]!.json),
        wireBytes: server.seen[0]!.wireBytes,
        encoding: "gzip",
      })
    }),
  )

  it.effect("logs the 415 gzip send and its plain re-send separately", () =>
    Effect.gen(function* () {
      const server = consoleServer([refused415, hello])
      const { timings } = yield* withTimings(send(server))
      const plain = Buffer.byteLength(server.seen[0]!.json)
      expect(timings).toHaveLength(2)
      expect(timings[0]).toMatchObject({ bytes: plain, wireBytes: server.seen[0]!.wireBytes, encoding: "gzip" })
      expect(timings[1]).toMatchObject({ bytes: plain, wireBytes: plain, encoding: "identity" })
      expect(server.seen[1]!.wireBytes).toBe(plain)
    }),
  )

  it.effect("gzips a prepared body of exactly 8 KiB and leaves one byte less plain", () =>
    Effect.gen(function* () {
      // The prepared body is the prompt plus a fixed JSON envelope; measure the envelope once.
      const probe = consoleServer([hello])
      yield* send(probe, { prompt: "x" })
      const envelope = Buffer.byteLength(probe.seen[0]!.json) - 1
      const at = (bytes: number) =>
        Effect.gen(function* () {
          const server = consoleServer([hello])
          yield* send(server, { prompt: "x".repeat(bytes - envelope) })
          return server.seen[0]!
        })
      const below = yield* at(CONSOLE_GZIP_MIN_BYTES - 1)
      const exact = yield* at(CONSOLE_GZIP_MIN_BYTES)
      expect(Buffer.byteLength(below.json)).toBe(8191)
      expect(below.encoding).toBeNull()
      expect(Buffer.byteLength(exact.json)).toBe(8192)
      expect(exact.encoding).toBe("gzip")
    }),
  )

  it.effect("leaves other providers plain", () =>
    Effect.gen(function* () {
      const server = consoleServer([hello])
      yield* send(server, { providerID: ProviderV2.ID.make("other") })
      expect(server.seen[0]!.encoding).toBeNull()
    }),
  )

  it.effect("a 415 from another provider is not re-sent", () =>
    Effect.gen(function* () {
      const server = consoleServer([refused415, hello])
      const exit = yield* send(server, { providerID: ProviderV2.ID.make("other") }).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(server.seen).toHaveLength(1)
      expect(exit._tag === "Failure" && Exit.isFailure(exit)).toBe(true)
      void LLMError
    }),
  )
})
