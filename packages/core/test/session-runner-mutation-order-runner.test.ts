// The real session runner applies same-file `edit` and `write` calls of one turn in stream order
// (PLAN-CODE-SPEED-v4 E1). The tools here are stand-ins that read, pause and write back, so two
// calls running at once lose the first update.
import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { LLMClient, LLMEvent, Model, type LLMClientShape, type LLMRequest } from "@redrob-code/llm"
import * as OpenAIChat from "@redrob-code/llm/protocols/openai-chat"
import { Database } from "@redrob-code/core/database/database"
import { makeLocationNode } from "@redrob-code/core/effect/app-node"
import { AppNodeBuilder } from "@redrob-code/core/effect/app-node-builder"
import { LayerNodePlatform } from "@redrob-code/core/effect/app-node-platform"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { EventV2 } from "@redrob-code/core/event"
import { PermissionV2 } from "@redrob-code/core/permission"
import { Project } from "@redrob-code/core/project"
import { ProjectTable } from "@redrob-code/core/project/sql"
import { QuestionV2 } from "@redrob-code/core/question"
import { AbsolutePath } from "@redrob-code/core/schema"
import { SessionV2 } from "@redrob-code/core/session"
import { Snapshot } from "@redrob-code/core/snapshot"
import { Prompt } from "@redrob-code/core/session/prompt"
import { SessionProjector } from "@redrob-code/core/session/projector"
import { SessionExecution } from "@redrob-code/core/session/execution"
import { SessionRunCoordinator } from "@redrob-code/core/session/run-coordinator"
import { SessionRunner } from "@redrob-code/core/session/runner"
import * as SessionRunnerLLM from "@redrob-code/core/session/runner/llm"
import { SessionRunnerModel } from "@redrob-code/core/session/runner/model"
import { ToolRegistry } from "@redrob-code/core/tool/registry"
import { ApplicationTools } from "@redrob-code/core/tool/application-tools"
import { AgentV2 } from "@redrob-code/core/agent"
import { Config } from "@redrob-code/core/config"
import { Tool } from "@redrob-code/core/tool/tool"
import { SessionTable } from "@redrob-code/core/session/sql"
import { SessionStore } from "@redrob-code/core/session/store"
import { SystemContext } from "@redrob-code/core/system-context"
import { SystemContextRegistry } from "@redrob-code/core/system-context/registry"
import { SkillGuidance } from "@redrob-code/core/skill/guidance"
import { ReferenceGuidance } from "@redrob-code/core/reference/guidance"
import { Location } from "@redrob-code/core/location"
import { Effect, Layer, Schema, Stream } from "effect"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

let responses: LLMEvent[][] = []
const client = Layer.succeed(
  LLMClient.Service,
  LLMClient.Service.of({
    prepare: () => Effect.die("unused"),
    stream: ((_request: LLMRequest) => Stream.fromIterable(responses.shift() ?? [])) as unknown as LLMClientShape["stream"],
    generate: () => Effect.die("unused"),
  }),
)
const model = Model.make({ id: "fake-model", provider: "fake", route: OpenAIChat.route })
const permission = Layer.succeed(
  PermissionV2.Service,
  PermissionV2.Service.of({
    assert: () => Effect.die("unused"),
    ask: () => Effect.die("unused"),
    reply: () => Effect.die("unused"),
    get: () => Effect.die("unused"),
    forSession: () => Effect.die("unused"),
    list: () => Effect.die("unused"),
  }),
)

const events: string[] = []
let active = 0
/** Read the file, give every other fiber many chances to run, then write it back with `text` appended. */
const appendTool = (name: string) =>
  Tool.make({
    description: `Stand-in ${name}`,
    input: Schema.Struct({ path: Schema.String, text: Schema.String }),
    output: Schema.Struct({ text: Schema.String }),
    toModelOutput: ({ output }) => [{ type: "text", text: output.text }],
    execute: ({ path: file, text }) =>
      Effect.gen(function* () {
        active++
        events.push(`start ${text}`)
        const before = yield* Effect.promise(() => fs.readFile(file, "utf8"))
        for (let i = 0; i < 200 && active === 1; i++) yield* Effect.yieldNow
        yield* Effect.promise(() => fs.writeFile(file, before + text))
        events.push(`end ${text}`)
        return { text: `${name} ${text}` }
      }).pipe(Effect.ensuring(Effect.sync(() => active--))),
  })
const tools = Layer.effectDiscard(
  ToolRegistry.Service.use((registry) => registry.register({ edit: appendTool("edit"), write: appendTool("write") })),
)
const toolsNode = makeLocationNode({ name: "test/mutation-order-tools", layer: tools, deps: () => [ToolRegistry.node] })
const models = SessionRunnerModel.layerWith(() => Effect.succeed(model))
const systemContext = AppNodeBuilder.build(SystemContextRegistry.node)
const skillGuidance = Layer.mock(SkillGuidance.Service, { load: () => Effect.succeed(SystemContext.empty) })
const referenceGuidance = Layer.mock(ReferenceGuidance.Service, { load: () => Effect.succeed(SystemContext.empty) })
const config = Layer.succeed(Config.Service, Config.Service.of({ entries: () => Effect.succeed([]) }))
const location = Location.boundNode({ directory: AbsolutePath.make("/project") })
const runnerLayer = AppNodeBuilder.build(SessionRunnerLLM.node, [
  [Snapshot.node, Snapshot.noopLayer],
  [LayerNodePlatform.llmClient, client],
  [SessionRunnerModel.node, models],
  [SystemContextRegistry.node, systemContext],
  [Location.node, location],
  [SkillGuidance.node, skillGuidance],
  [ReferenceGuidance.node, referenceGuidance],
  [PermissionV2.node, permission],
  [Config.node, config],
])
const execution = Layer.effect(
  SessionExecution.Service,
  Effect.gen(function* () {
    const sessionRunner = yield* SessionRunner.Service
    const coordinator = yield* SessionRunCoordinator.make<SessionV2.ID, SessionRunner.RunError>({
      drain: (sessionID, force) => sessionRunner.run({ sessionID, force }),
    })
    return SessionExecution.Service.of({
      active: coordinator.active,
      resume: coordinator.run,
      wake: coordinator.wake,
      interrupt: coordinator.interrupt,
    })
  }),
).pipe(Layer.provide(runnerLayer))
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      EventV2.node,
      QuestionV2.node,
      SessionProjector.node,
      SessionStore.node,
      ApplicationTools.node,
      AgentV2.node,
      ToolRegistry.node,
      ToolRegistry.toolsNode,
      toolsNode,
      SessionRunnerModel.node,
      SystemContextRegistry.node,
      SkillGuidance.node,
      ReferenceGuidance.node,
      Config.node,
      Snapshot.node,
      SessionRunnerLLM.node,
      SessionExecution.node,
      SessionV2.node,
    ]),
    [
      [LayerNodePlatform.llmClient, client],
      [PermissionV2.node, permission],
      [SessionRunnerModel.node, models],
      [SystemContextRegistry.node, systemContext],
      [Location.node, location],
      [SkillGuidance.node, skillGuidance],
      [ReferenceGuidance.node, referenceGuidance],
      [Snapshot.node, Snapshot.noopLayer],
      [SessionExecution.node, execution],
      [Config.node, config],
    ],
  ),
)
const sessionID = SessionV2.ID.make("ses_mutation_order_runner")

describe("SessionRunnerLLM mutation order", () => {
  it.live("runs same-file edit and write calls of one turn in stream order", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          const file = path.join(tmp.path, "a.txt")
          yield* Effect.promise(() => fs.writeFile(file, ""))
          const { db } = yield* Database.Service
          yield* db
            .insert(ProjectTable)
            .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
            .onConflictDoNothing()
            .run()
            .pipe(Effect.orDie)
          yield* db
            .insert(SessionTable)
            .values({
              id: sessionID,
              project_id: Project.ID.global,
              slug: sessionID,
              directory: "/project",
              title: "test",
              version: "test",
            })
            .onConflictDoNothing()
            .run()
            .pipe(Effect.orDie)
          const session = yield* SessionV2.Service
          yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Change a.txt" }), resume: false })
          responses = [
            [
              LLMEvent.stepStart({ index: 0 }),
              LLMEvent.toolCall({ id: "call-1", name: "edit", input: { path: file, text: "1" } }),
              LLMEvent.toolCall({ id: "call-2", name: "write", input: { path: file, text: "2" } }),
              LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
              LLMEvent.finish({ reason: "tool-calls" }),
            ],
            [
              LLMEvent.stepStart({ index: 0 }),
              LLMEvent.stepFinish({ index: 0, reason: "stop" }),
              LLMEvent.finish({ reason: "stop" }),
            ],
          ]
          events.length = 0

          yield* session.resume(sessionID)

          expect(events).toEqual(["start 1", "end 1", "start 2", "end 2"])
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("12")
          const context = yield* session.context(sessionID)
          expect(context[1]).toMatchObject({
            type: "assistant",
            content: [
              { type: "tool", id: "call-1", state: { status: "completed", structured: { text: "edit 1" } } },
              { type: "tool", id: "call-2", state: { status: "completed", structured: { text: "write 2" } } },
            ],
          })
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )
})
