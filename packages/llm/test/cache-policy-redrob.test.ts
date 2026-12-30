import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { LLM, Message, ToolCallPart, type LLMRequest } from "../src"
import * as OpenAIChat from "../src/protocols/openai-chat"
import * as OpenAICompatibleChat from "../src/protocols/openai-compatible-chat"
import { Auth, LLMClient } from "../src/route"
import { it } from "./lib/effect"

const model = (provider: string) =>
  OpenAICompatibleChat.route
    .with({ provider, endpoint: { baseURL: "https://console.redrob.test/v1/" }, auth: Auth.bearer("test") })
    .model({ id: "claude-opus-5-5" })

const tools = [{ name: "read", description: "Read", inputSchema: { type: "object", properties: {} } }]
const call = (id: string) => Message.assistant(ToolCallPart.make({ id, name: "read", input: { path: id } }))
const result = (id: string) => Message.tool({ id, name: "read", result: `text ${id}`, resultType: "text" })

// One user turn, then a tool round-trip per request: what a Chat hand-off looks like.
const loop = (provider: string, steps: number) => {
  const messages: Message[] = [Message.user("Build the report.")]
  for (let step = 1; step < steps; step++) messages.push(call(`call_${step}`), result(`call_${step}`))
  return LLM.request({ model: model(provider), system: "You are Redrob.", tools, messages })
}

const marked = (request: LLMRequest) =>
  LLMClient.prepare<OpenAIChat.OpenAIChatBody>(request).pipe(
    Effect.map((prepared) => ({
      tools: (prepared.body.tools ?? []).map((tool) => tool.cache_control !== undefined),
      messages: prepared.body.messages.map((message) => message.cache_control !== undefined),
    })),
  )

describe("redrob cache policy", () => {
  it.effect("the message breakpoint moves to the newest message on every request of a tool loop", () =>
    Effect.gen(function* () {
      // system, user, then (assistant call, tool result) per earlier step.
      expect(yield* marked(loop("redrob", 1))).toEqual({ tools: [true], messages: [true, true] })
      expect(yield* marked(loop("redrob", 2))).toEqual({ tools: [true], messages: [true, false, false, true] })
      expect(yield* marked(loop("redrob", 3))).toEqual({
        tools: [true],
        messages: [true, false, false, false, false, true],
      })
    }),
  )

  it.effect("other openai-compatible providers still get no hints", () =>
    Effect.gen(function* () {
      const prepared = yield* LLMClient.prepare(loop("deepseek", 3))
      expect(JSON.stringify(prepared.body)).not.toContain("cache_control")
    }),
  )
})
