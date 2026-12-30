import { Config, ConfigProvider, Context, Effect, Layer, Option } from "effect"
import { ConfigService } from "@/effect/config-service"

const bool = (name: string) => Config.boolean(name).pipe(Config.withDefault(false))
const positiveInteger = (name: string) =>
  Config.number(name).pipe(
    Config.map((value) => (Number.isInteger(value) && value > 0 ? value : undefined)),
    Config.orElse(() => Config.succeed(undefined)),
  )
const experimental = bool("REDROB_EXPERIMENTAL")
const enabledByExperimental = (name: string) =>
  Config.all({ experimental, enabled: Config.boolean(name).pipe(Config.option) }).pipe(
    Config.map((flags) => Option.getOrElse(flags.enabled, () => flags.experimental)),
  )

export class Service extends ConfigService.Service<Service>()("@redrob/RuntimeFlags", {
  autoShare: bool("REDROB_AUTO_SHARE"),
  pure: bool("REDROB_PURE"),
  disableDefaultPlugins: bool("REDROB_DISABLE_DEFAULT_PLUGINS"),
  disableExternalSkills: bool("REDROB_DISABLE_EXTERNAL_SKILLS"),
  disableLspDownload: bool("REDROB_DISABLE_LSP_DOWNLOAD"),
  disableClaudeCodePrompt: Config.all({
    broad: bool("REDROB_DISABLE_CLAUDE_CODE"),
    direct: bool("REDROB_DISABLE_CLAUDE_CODE_PROMPT"),
  }).pipe(Config.map((flags) => flags.broad || flags.direct)),
  disableClaudeCodeSkills: Config.all({
    broad: bool("REDROB_DISABLE_CLAUDE_CODE"),
    direct: bool("REDROB_DISABLE_CLAUDE_CODE_SKILLS"),
  }).pipe(Config.map((flags) => flags.broad || flags.direct)),
  disableClaudeCodeCommands: Config.all({
    broad: bool("REDROB_DISABLE_CLAUDE_CODE"),
    direct: bool("REDROB_DISABLE_CLAUDE_CODE_COMMANDS"),
  }).pipe(Config.map((flags) => flags.broad || flags.direct)),
  enableExa: Config.all({
    experimental,
    enabled: bool("REDROB_ENABLE_EXA"),
    legacy: bool("REDROB_EXPERIMENTAL_EXA"),
  }).pipe(Config.map((flags) => flags.experimental || flags.enabled || flags.legacy)),
  enableParallel: Config.all({
    enabled: bool("REDROB_ENABLE_PARALLEL"),
    legacy: bool("REDROB_EXPERIMENTAL_PARALLEL"),
  }).pipe(Config.map((flags) => flags.enabled || flags.legacy)),
  enableExperimentalModels: bool("REDROB_ENABLE_EXPERIMENTAL_MODELS"),
  enableQuestionTool: bool("REDROB_ENABLE_QUESTION_TOOL"),
  experimentalReferences: enabledByExperimental("REDROB_EXPERIMENTAL_REFERENCES"),
  // On by default since upstream opencode #63382; set it to false to make subagents run in the foreground again.
  experimentalBackgroundSubagents: Config.boolean("REDROB_EXPERIMENTAL_BACKGROUND_SUBAGENTS").pipe(
    Config.withDefault(true),
  ),
  experimentalLspTy: bool("REDROB_EXPERIMENTAL_LSP_TY"),
  experimentalLspTool: enabledByExperimental("REDROB_EXPERIMENTAL_LSP_TOOL"),
  experimentalOxfmt: enabledByExperimental("REDROB_EXPERIMENTAL_OXFMT"),
  experimentalPlanMode: enabledByExperimental("REDROB_EXPERIMENTAL_PLAN_MODE"),
  experimentalCodeMode: enabledByExperimental("REDROB_EXPERIMENTAL_CODE_MODE"),
  experimentalEventSystem: enabledByExperimental("REDROB_EXPERIMENTAL_EVENT_SYSTEM"),
  experimentalWorkspaces: enabledByExperimental("REDROB_EXPERIMENTAL_WORKSPACES"),
  experimentalIconDiscovery: enabledByExperimental("REDROB_EXPERIMENTAL_ICON_DISCOVERY"),
  outputTokenMax: positiveInteger("REDROB_EXPERIMENTAL_OUTPUT_TOKEN_MAX"),
  bashDefaultTimeoutMs: positiveInteger("REDROB_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS"),
  experimentalNativeLlm: bool("REDROB_EXPERIMENTAL_NATIVE_LLM"),
  client: Config.string("REDROB_CLIENT").pipe(Config.withDefault("cli")),
}) {}

export type Info = Context.Service.Shape<typeof Service>

const emptyConfigLayer = Service.layer.pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
  Layer.orDie,
)

export const layer = (overrides: Partial<Info> = {}) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const flags = yield* Service
      return Service.of({ ...flags, ...overrides })
    }),
  ).pipe(Layer.provide(emptyConfigLayer))

export const node = LayerNode.make({ service: Service, layer: Service.layer.pipe(Layer.orDie), deps: () => [] })

export * as RuntimeFlags from "./runtime-flags"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
