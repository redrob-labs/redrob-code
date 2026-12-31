import fs from "fs"
import os from "os"
import path from "path"
import { afterEach, describe, expect } from "bun:test"
import { LLMClient, LLMEvent, Model, type LLMClientShape, type LLMRequest } from "@redrob-code/llm"
import * as OpenAIChat from "@redrob-code/llm/protocols/openai-chat"
import { AgentV2 } from "@redrob-code/core/agent"
import { Config } from "@redrob-code/core/config"
import { Database } from "@redrob-code/core/database/database"
import { makeLocationNode } from "@redrob-code/core/effect/app-node"
import { AppNodeBuilder } from "@redrob-code/core/effect/app-node-builder"
import { LayerNodePlatform } from "@redrob-code/core/effect/app-node-platform"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { EventV2 } from "@redrob-code/core/event"
import { Location } from "@redrob-code/core/location"
import { PermissionV2 } from "@redrob-code/core/permission"
import { MobileProfile } from "@redrob-code/core/permission/mobile"
import { RunScope } from "@redrob-code/core/permission/run-scope"
import { Project } from "@redrob-code/core/project"
import { ProjectTable } from "@redrob-code/core/project/sql"
import { QuestionV2 } from "@redrob-code/core/question"
import { ReferenceGuidance } from "@redrob-code/core/reference/guidance"
import { AbsolutePath } from "@redrob-code/core/schema"
import { SessionV2 } from "@redrob-code/core/session"
import { SessionExecution } from "@redrob-code/core/session/execution"
import { Prompt } from "@redrob-code/core/session/prompt"
import { SessionProjector } from "@redrob-code/core/session/projector"
import { SessionRunCoordinator } from "@redrob-code/core/session/run-coordinator"
import { SessionRunner } from "@redrob-code/core/session/runner"
import * as SessionRunnerLLM from "@redrob-code/core/session/runner/llm"
import { SessionRunnerModel } from "@redrob-code/core/session/runner/model"
import { SessionTable } from "@redrob-code/core/session/sql"
import { SessionStore } from "@redrob-code/core/session/store"
import { SkillGuidance } from "@redrob-code/core/skill/guidance"
import { Snapshot } from "@redrob-code/core/snapshot"
import { SystemContext } from "@redrob-code/core/system-context"
import { SystemContextRegistry } from "@redrob-code/core/system-context/registry"
import { ApplicationTools } from "@redrob-code/core/tool/application-tools"
import { ToolRegistry } from "@redrob-code/core/tool/registry"
import { Tool } from "@redrob-code/core/tool/tool"
import { Effect, Layer, Schema, Stream } from "effect"
import { testEffect } from "./lib/effect"

// The run-scope side of the tool list (SPEC-WAVE-C D-2): a package that declares `shell: none` drops bash.

const requests: LLMRequest[] = []
let responses: LLMEvent[][] = []
const shells: string[] = []
const client = Layer.succeed(
  LLMClient.Service,
  LLMClient.Service.of({
    prepare: () => Effect.die("unused"),
    stream: ((request: LLMRequest) => {
      requests.push(request)
      return Stream.fromIterable(responses.shift() ?? [])
    }) as unknown as LLMClientShape["stream"],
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
const tools = Layer.effectDiscard(
  ToolRegistry.Service.use((registry) =>
    registry.register({
      echo: Tool.make({
        description: "Echo text",
        input: Schema.Struct({ text: Schema.String }),
        output: Schema.Struct({ text: Schema.String }),
        toModelOutput: ({ output }) => [{ type: "text", text: output.text }],
        execute: ({ text }) => Effect.succeed({ text }),
      }),
      bash: Tool.make({
        description: "Run a shell command",
        input: Schema.Struct({ command: Schema.String }),
        output: Schema.Struct({ text: Schema.String }),
        toModelOutput: ({ output }) => [{ type: "text", text: output.text }],
        execute: ({ command }) => Effect.sync(() => (shells.push(command), { text: "ran" })),
      }),
    }),
  ),
)
const toolsNode = makeLocationNode({ name: "test/run-scope-tools", layer: tools, deps: () => [ToolRegistry.node] })
const models = SessionRunnerModel.layerWith(() => Effect.succeed(model))
const systemContext = Layer.effectDiscard(
  SystemContextRegistry.Service.pipe(
    Effect.flatMap((registry) =>
      registry.register({ key: SystemContext.Key.make("test/context"), load: Effect.succeed(SystemContext.empty) }),
    ),
  ),
).pipe(Layer.provideMerge(AppNodeBuilder.build(SystemContextRegistry.node)))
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

const SKILL = "pkg"
const VERSION = "1.0.0"
const DIGEST = "c".repeat(64)
const ENTRY = "scripts/run.py"

/** An installed package whose manifest carries `shell` (omitted when undefined), with its install record. */
function install(shell: string | undefined): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "run-scope-tools-"))
  const write = (name: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), text)
  }
  const files = { "SKILL.md": "# pkg", [ENTRY]: "print('run')" }
  for (const [name, text] of Object.entries(files)) write(name, text)
  const rows = Object.entries(files).map(([name, text]) => ({ path: name, sha256: RunScope.sha256(Buffer.from(text)) }))
  write(
    ".redrob-package.json",
    JSON.stringify({ schema: 1, name: SKILL, version: VERSION, files: rows, ...(shell ? { shell } : {}) }),
  )
  write(".redrob-version", VERSION)
  write(".redrob-digest", `sha256:${DIGEST}`)
  write(".redrob-cert.json", "{}")
  const record: Record<string, string> = {}
  for (const name of RunScope.INSTALL_ENTRIES) record[name] = RunScope.sha256(fs.readFileSync(path.join(root, name)))
  fs.mkdirSync(path.dirname(RunScope.recordPath(SKILL, DIGEST)), { recursive: true })
  fs.writeFileSync(RunScope.recordPath(SKILL, DIGEST), JSON.stringify({ schema: 1, digest: DIGEST, files: record }))
  created.push(root, RunScope.recordPath(SKILL, DIGEST))
  return fs.realpathSync.native(root)
}

const scoped = (sessionId: string, shell: string | undefined) =>
  RunScope.fromPackage({
    sessionId,
    skill: SKILL,
    version: VERSION,
    digest: DIGEST,
    root: install(shell),
    entries: [ENTRY],
    maxScriptRuns: 60,
  })

const used: string[] = []
/** Package roots and install records the fixtures wrote. */
const created: string[] = []
afterEach(() => {
  for (const id of used.splice(0)) MobileProfile.clearGrant(id)
  for (const file of created.splice(0)) fs.rmSync(file, { recursive: true, force: true })
})

/** A fresh session; one prompt and one turn; the tool names the model was offered on each request. */
const turn = (id: string) =>
  Effect.gen(function* () {
    const sessionID = SessionV2.ID.make(id)
    used.push(sessionID)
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
        slug: id,
        directory: "/project",
        title: "t",
        version: "t",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const session = yield* SessionV2.Service
    yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Go" }), resume: false })
    requests.length = 0
    yield* session.resume(sessionID)
    return { names: requests.map((request) => request.tools.map((tool) => tool.name)), session, sessionID }
  })

const text = (id: string, value: string) => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.textStart({ id }),
  LLMEvent.textDelta({ id, text: value }),
  LLMEvent.textEnd({ id }),
  LLMEvent.stepFinish({ index: 0, reason: "stop" }),
  LLMEvent.finish({ reason: "stop" }),
]

describe("run scope tool list", () => {
  it.effect("run scope without shell drops bash", () =>
    Effect.gen(function* () {
      // Unscoped: bash is offered.
      responses = [text("a", "ok")]
      expect((yield* turn("ses_tools_unscoped")).names).toEqual([["echo", "bash"]])

      // A scope from a manifest without `shell`, and one with `allowed`: bash stays.
      for (const [id, shell] of [
        ["ses_tools_absent", undefined],
        ["ses_tools_allowed", "allowed"],
      ] as const) {
        const scope = scoped(id, shell)
        expect(scope?.shell).toBe(shell)
        RunScope.set(scope!)
        responses = [text("b", "ok")]
        expect((yield* turn(id)).names).toEqual([["echo", "bash"]])
      }

      // `shell: none` from the manifest: the scoped session's list has no bash.
      const none = scoped("ses_tools_none", "none")
      expect(none?.shell).toBe("none")
      RunScope.set(none!)
      responses = [text("c", "ok")]
      expect((yield* turn("ses_tools_none")).names).toEqual([["echo"]])

      // A `shell` value this engine does not know gives no scope at all (every script asks).
      expect(scoped("ses_tools_other", "sometimes")).toBeUndefined()
    }),
  )

  it.effect("unoffered bash call is an unknown tool", () =>
    Effect.gen(function* () {
      const id = "ses_tools_bash_named"
      RunScope.set(scoped(id, "none")!)
      shells.length = 0
      responses = [
        [
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolCall({ id: "call-bash", name: "bash", input: { command: "pip install x" } }),
          LLMEvent.stepFinish({ index: 0, reason: "tool-calls" }),
          LLMEvent.finish({ reason: "tool-calls" }),
        ],
        text("after", "done"),
      ]
      const { names, session, sessionID } = yield* turn(id)
      expect(names).toEqual([["echo"], ["echo"]])
      expect(shells).toEqual([])
      expect(yield* session.context(sessionID)).toMatchObject([
        { type: "user", text: "Go" },
        {
          type: "assistant",
          content: [{ type: "tool", id: "call-bash", state: { status: "error", error: { message: "Unknown tool: bash" } } }],
        },
        { type: "assistant", finish: "stop" },
      ])
    }),
  )
})
