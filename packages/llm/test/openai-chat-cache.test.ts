import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { CacheHint, LLM, Message, ToolCallPart, ToolDefinition } from "../src"
import * as OpenAIChat from "../src/protocols/openai-chat"
import * as OpenAICompatibleChat from "../src/protocols/openai-compatible-chat"
import { Auth, LLMClient } from "../src/route"
import { it } from "./lib/effect"
import { fixedResponse } from "./lib/http"
import { deltaChunk, usageChunk } from "./lib/openai-chunks"
import { sseEvents } from "./lib/sse"

const compatible = (provider: string) =>
  OpenAICompatibleChat.route
    .with({ provider, endpoint: { baseURL: "https://console.redrob.test/v1/" }, auth: Auth.bearer("test") })
    .model({ id: "claude-opus-5-5" })

const hint = new CacheHint({ type: "ephemeral" })
const schema = { type: "object", properties: {} } as const

// The shape the session builds: hints on the last tool, the system turn and the chosen messages.
const hinted = (provider: string) =>
  LLM.request({
    model: compatible(provider),
    system: [{ type: "text", text: "You are concise.", cache: hint }],
    tools: [
      ToolDefinition.make({ name: "read", description: "Read", inputSchema: schema }),
      ToolDefinition.make({ name: "write", description: "Write", inputSchema: schema, cache: hint }),
    ],
    messages: [
      Message.user({ type: "text", text: "Build it.", cache: hint }),
      Message.assistant(ToolCallPart.make({ id: "call_1", name: "read", input: { path: "a" } })),
      Message.tool({ id: "call_1", name: "read", result: "file text", resultType: "text", cache: hint }),
    ],
  })

describe("OpenAI Chat cache markers", () => {
  it.effect("redrob lowering keeps cache markers", () =>
    Effect.gen(function* () {
      const prepared = yield* LLMClient.prepare<OpenAIChat.OpenAIChatBody>(hinted("redrob"))
      const marker = { type: "ephemeral" as const }

      expect(prepared.body.tools?.map((tool) => tool.cache_control)).toEqual([undefined, marker])
      expect(prepared.body.messages).toEqual([
        { role: "system", content: "You are concise.", cache_control: marker },
        { role: "user", content: "Build it.", cache_control: marker },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } }],
        },
        { role: "tool", tool_call_id: "call_1", content: "file text", cache_control: marker },
      ])
    }),
  )

  it.effect("redrob lowering stops at the 4 cache points Bedrock accepts", () =>
    Effect.gen(function* () {
      const base = hinted("redrob")
      const prepared = yield* LLMClient.prepare<OpenAIChat.OpenAIChatBody>(
        LLM.updateRequest(base, {
          messages: [...base.messages, Message.user({ type: "text", text: "More.", cache: hint })],
        }),
      )

      expect(JSON.stringify(prepared.body).split('"cache_control"').length - 1).toBe(4)
      expect(prepared.body.messages.at(-1)).toEqual({ role: "user", content: "More." })
    }),
  )

  it.effect("other providers emit no cache markers", () =>
    Effect.gen(function* () {
      const prepared = yield* LLMClient.prepare<OpenAIChat.OpenAIChatBody>(hinted("deepseek"))

      expect(JSON.stringify(prepared.body)).not.toContain("cache_control")
      expect(prepared.body.messages).toEqual([
        { role: "system", content: "You are concise." },
        { role: "user", content: "Build it." },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } }],
        },
        { role: "tool", tool_call_id: "call_1", content: "file text" },
      ])
    }),
  )

  it.effect("usage parses cache writes and reads", () =>
    Effect.gen(function* () {
      const body = sseEvents(
        deltaChunk({ role: "assistant", content: "Done" }),
        deltaChunk({}, "stop"),
        usageChunk({
          prompt_tokens: 100,
          completion_tokens: 5,
          total_tokens: 105,
          prompt_tokens_details: { cached_tokens: 60, cache_creation_tokens: 30 },
        }),
      )
      const response = yield* LLMClient.generate(LLM.request({ model: compatible("redrob"), prompt: "Go." })).pipe(
        Effect.provide(fixedResponse(body)),
      )

      expect(response.usage).toMatchObject({
        inputTokens: 100,
        cacheReadInputTokens: 60,
        cacheWriteInputTokens: 30,
        nonCachedInputTokens: 10,
      })
    }),
  )
})
