export * as SkillGuidance from "./guidance"

import { makeLocationNode } from "../effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { AgentV2 } from "../agent"
import { PermissionV2 } from "../permission"
import { SkillV2 } from "../skill"
import { SystemContext } from "../system-context/index"

const Summary = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
})
type Summary = typeof Summary.Type

/** Characters of a description the list keeps (PROGRAM-v6 E4); the skill tool still returns the full text. */
export const DESCRIPTION_CAP = 200

/**
 * PURE. One line's worth of a description: whitespace collapsed, cut at the last word boundary at or before the
 * cap (a hard cut when the first word is longer than the cap, never inside a surrogate pair).
 */
export function compact(description: string): string {
  const flat = description.replace(/\s+/g, " ").trim()
  if (flat.length <= DESCRIPTION_CAP) return flat
  const boundary = flat.lastIndexOf(" ", DESCRIPTION_CAP)
  return (
    boundary > 0 ? flat.slice(0, boundary) : flat.slice(0, DESCRIPTION_CAP).replace(/[\uD800-\uDBFF]$/, "")
  ).trimEnd()
}

/** PURE. The skill list as the prompt carries it: one line per skill, in the given order. */
export const render = (skills: ReadonlyArray<Summary>) =>
  [
    "Skills provide specialized instructions and workflows for specific tasks.",
    "Use the skill tool to load a skill when a task matches its description.",
    ...(skills.length === 0
      ? ["No skills are currently available."]
      : ["Available skills:", ...skills.map((skill) => `- ${skill.name}: ${compact(skill.description)}`)]),
  ].join("\n")

export interface Interface {
  /** With `only`, the list names that one skill (a hand-off run's): the rest of the catalogue stays out of the prompt. */
  readonly load: (agent: AgentV2.Selection, only?: string) => Effect.Effect<SystemContext.SystemContext>
}

export class Service extends Context.Service<Service, Interface>()("@redrob/v2/SkillGuidance") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const skills = yield* SkillV2.Service

    return Service.of({
      load: Effect.fn("SkillGuidance.load")(function* (selection, only) {
        const agent = selection.info
        if (!agent) return SystemContext.empty
        const permitted = SkillV2.available(yield* skills.list(), agent)
        if (permitted.length === 0 && PermissionV2.evaluate("skill", "*", agent.permissions).effect === "deny")
          return SystemContext.empty
        const available = permitted
          .filter((skill) => only === undefined || skill.name === only)
          .flatMap((skill) =>
            skill.description === undefined ? [] : [{ name: skill.name, description: skill.description }],
          )
          .toSorted((a, b) => a.name.localeCompare(b.name))
        if (only !== undefined && available.length === 0) return SystemContext.empty
        return SystemContext.make({
          key: SystemContext.Key.make("core/skill-guidance"),
          codec: Schema.toCodecJson(Schema.Array(Summary)),
          load: Effect.succeed(available),
          baseline: render,
          update: (_previous, current) =>
            [
              "The available skills have changed. This list supersedes the previous available skills list.",
              render(current),
            ].join("\n"),
          removed: () =>
            only === undefined
              ? "Skill guidance is no longer available. Do not use any previously listed skill."
              : "Skill guidance is no longer available.",
        })
      }),
    })
  }),
)

export const locationLayer = layer

export const node = makeLocationNode({ service: Service, layer, deps: () => [SkillV2.node] })
