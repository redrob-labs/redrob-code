export * as SkillTool from "./skill"

import { ToolFailure } from "@redrob-code/llm"
import { Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { AgentV2 } from "../agent"
import { EventV2 } from "../event"
import { FSUtil } from "../fs-util"
import { Location } from "../location"
import { SkillV2 } from "../skill"
import { SkillActivation } from "../skill/activation"
import { PermissionV2 } from "../permission"
import { PermissionSaved } from "../permission/saved"
import { SessionV2 } from "../session"
import { SessionStore } from "../session/store"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "skill"

export const Input = Schema.Struct({
  name: Schema.String.annotate({ description: "The name of the skill from the available skills list" }),
})

export const Output = Schema.Struct({
  name: Schema.String,
  directory: Schema.String,
  output: Schema.String,
})

export const description = [
  "Load a specialized skill when the task at hand matches one of the available skills in the system context.",
  "",
  "Use this tool to inject the skill's instructions and resources into the current conversation. The output may contain detailed workflow guidance as well as references to scripts, files, etc. in the same directory as the skill.",
  "",
  "The skill name must match one of the available skills in the system context.",
].join("\n")

export const toModelOutput = SkillActivation.toModelOutput

const unableToLoad = (name: string, error?: unknown) =>
  new ToolFailure({ message: `Unable to load skill ${name}`, error })

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const fs = yield* FSUtil.Service
    const skills = yield* SkillV2.Service
    const permission = yield* PermissionV2.Service
    const location = yield* Location.Service

    // The hand-off executor preloads a run's skill into its session in this location (skill/activation.ts).
    const runPromise = Effect.runPromiseWith(
      yield* Effect.context<
        | SkillV2.Service
        | FSUtil.Service
        | EventV2.Service
        | Location.Service
        | AgentV2.Service
        | SessionStore.Service
        | PermissionSaved.Service
      >(),
    )
    const unregister = SkillActivation.register(location.directory, {
      preload: (input) =>
        runPromise(SkillActivation.preload({ sessionID: SessionV2.ID.make(input.sessionID), name: input.name })),
      note: (input) =>
        runPromise(SkillActivation.note({ sessionID: SessionV2.ID.make(input.sessionID), text: input.text })),
    })
    yield* Effect.addFinalizer(() => Effect.sync(unregister))

    yield* tools
      .register({
        [name]: Tool.make({
          description,
          input: Input,
          output: Output,
          toModelOutput: ({ output }) => [{ type: "text", text: output.output }],
          execute: (input, context) =>
            SkillActivation.activate(
              { skills, permission, fs },
              {
                name: input.name,
                sessionID: context.sessionID,
                agent: context.agent,
                source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
              },
            ).pipe(
              Effect.mapError((error) =>
                unableToLoad(input.name, error._tag === "SkillActivation.NotFoundError" ? undefined : error),
              ),
            ),
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/skill",
  layer,
  deps: () => [
    ToolRegistry.node,
    FSUtil.node,
    SkillV2.node,
    PermissionV2.node,
    Location.node,
    EventV2.node,
    AgentV2.node,
    SessionStore.node,
    PermissionSaved.node,
  ],
})
