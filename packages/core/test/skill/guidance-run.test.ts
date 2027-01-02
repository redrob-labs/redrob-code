import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AgentV2 } from "@redrob-code/core/agent"
import { AppNodeBuilder } from "@redrob-code/core/effect/app-node-builder"
import { AbsolutePath } from "@redrob-code/core/schema"
import { SkillV2 } from "@redrob-code/core/skill"
import { SystemContext } from "@redrob-code/core/system-context"
import { SkillGuidance } from "@redrob-code/core/skill/guidance"
import { it } from "../lib/effect"

/** PROGRAM-v6 A2 E1: a hand-off run's skill guidance names only the run scope's skill. */

const build = AgentV2.ID.make("build")
const skill = (name: string, description: string) =>
  SkillV2.Info.make({
    name,
    description,
    location: AbsolutePath.make(path.resolve(`/skills/${name}/SKILL.md`)),
    content: `${name} guidance`,
  })
const catalogue = [skill("zeta", "Last one"), skill("kbd", "Korean business documents"), skill("alpha", "First one")]

const layer = AppNodeBuilder.build(SkillGuidance.node, [
  [SkillV2.node, Layer.mock(SkillV2.Service, { list: () => Effect.succeed(catalogue) })],
])
const agent = AgentV2.Info.make(AgentV2.Info.empty(build))
const baseline = (only?: string) =>
  Effect.gen(function* () {
    const guidance = yield* SkillGuidance.Service
    return (yield* guidance.load({ id: agent.id, info: agent }, only).pipe(Effect.flatMap(SystemContext.initialize)))
      .baseline
  })

describe("SkillGuidance.load with a skill filter", () => {
  it.effect("a run session's guidance has one entry, byte-stable across two loads", () =>
    Effect.gen(function* () {
      const first = yield* baseline("kbd")
      expect(first).toContain("kbd")
      expect(first).toContain("Korean business documents")
      expect(first).not.toContain("alpha")
      expect(first).not.toContain("zeta")
      expect(yield* baseline("kbd")).toBe(first)
    }).pipe(Effect.provide(layer)),
  )

  it.effect("an ordinary session lists every permitted skill, byte-stable across two loads", () =>
    Effect.gen(function* () {
      const first = yield* baseline()
      for (const name of ["alpha", "kbd", "zeta"]) expect(first).toContain(name)
      expect(first.indexOf("alpha")).toBeLessThan(first.indexOf("kbd"))
      expect(first.indexOf("kbd")).toBeLessThan(first.indexOf("zeta"))
      expect(yield* baseline()).toBe(first)
    }).pipe(Effect.provide(layer)),
  )

  it.effect("a filtered run whose listed skill disappears does not forbid that skill", () => {
    let listed = catalogue
    const droppingLayer = AppNodeBuilder.build(SkillGuidance.node, [
      [SkillV2.node, Layer.mock(SkillV2.Service, { list: () => Effect.succeed(listed) })],
    ])
    return Effect.gen(function* () {
      const guidance = yield* SkillGuidance.Service
      const initialized = yield* guidance
        .load({ id: agent.id, info: agent }, "kbd")
        .pipe(Effect.flatMap(SystemContext.initialize))
      listed = []
      const reconciled = yield* guidance
        .load({ id: agent.id, info: agent }, "kbd")
        .pipe(Effect.flatMap((context) => SystemContext.reconcile(context, initialized.snapshot)))
      expect(reconciled).toMatchObject({
        _tag: "Updated",
        text: "Skill guidance is no longer available.",
      })
    }).pipe(Effect.provide(droppingLayer))
  })

  it.effect("a filtered run whose skill moved out of the index emits no contradictory catalogue guidance", () =>
    Effect.gen(function* () {
      expect(yield* baseline("missing")).toBe("")
    }).pipe(Effect.provide(layer)),
  )
})
