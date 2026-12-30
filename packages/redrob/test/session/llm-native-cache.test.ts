import { describe, expect } from "bun:test"
import { LLMClient, RequestExecutor, WebSocketExecutor } from "@redrob-code/llm/route"
import type { ModelMessage } from "ai"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/unstable/http"
import { LLMNative } from "@/session/llm/native-request"
import { ProviderTransform } from "@/provider/transform"
import type { Provider } from "@/provider/provider"
import { testEffect } from "../lib/effect"
import { ProviderV2 } from "@redrob-code/core/provider"
import { ModelV2 } from "@redrob-code/core/model"

const model = (providerID: string, npm: string): Provider.Model => ({
  id: ModelV2.ID.make("claude-opus-5-5"),
  providerID: ProviderV2.ID.make(providerID),
  api: { id: "claude-opus-5-5", url: "https://console.redrob.test/v1", npm },
  name: "Claude Opus 5.5",
  capabilities: {
    temperature: true,
    reasoning: true,
    attachment: true,
    toolcall: true,
    input: { text: true, audio: false, image: true, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: 1_000_000, input: 1_000_000, output: 32_000 },
  status: "active",
  options: {},
  headers: {},
  release_date: "2026-01-01",
})

const it = testEffect(
  LLMClient.layer.pipe(
    Layer.provide(
      Layer.mergeAll(RequestExecutor.layer.pipe(Layer.provide(FetchHttpClient.layer)), WebSocketExecutor.layer),
    ),
  ),
)

const history = (): ModelMessage[] => [
  { role: "system", content: "You are Redrob." },
  { role: "user", content: "Build the report." },
  { role: "assistant", content: [{ type: "text", text: "Reading." }] },
  { role: "user", content: [{ type: "text", text: "Go on." }] },
]

const body = (target: Provider.Model) =>
  LLMClient.prepare(
    LLMNative.request({
      model: target,
      apiKey: "test",
      messages: ProviderTransform.message(history(), target, {}),
      tools: { read: { description: "Read", inputSchema: { type: "object", properties: {} } } },
    }),
  ).pipe(Effect.map((prepared) => prepared.body as { messages: unknown[]; tools: unknown[] }))

describe("native request cache hints", () => {
  it.effect("carries the transform's breakpoints for redrob", () =>
    Effect.gen(function* () {
      const prepared = yield* body(model("redrob", "@ai-sdk/openai-compatible"))
      const marker = { type: "ephemeral" }

      expect(prepared.tools).toMatchObject([{ function: { name: "read" }, cache_control: marker }])
      expect(prepared.messages).toEqual([
        { role: "system", content: "You are Redrob.", cache_control: marker },
        { role: "user", content: "Build the report." },
        { role: "assistant", content: "Reading.", cache_control: marker },
        { role: "user", content: "Go on.", cache_control: marker },
      ])
    }),
  )

  it.effect("leaves another OpenAI-compatible provider without markers", () =>
    Effect.gen(function* () {
      const prepared = yield* body(model("acme", "@ai-sdk/openai-compatible"))

      expect(JSON.stringify(prepared)).not.toContain("cache_control")
    }),
  )
})
