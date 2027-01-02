import path from "path"
import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { AgentV2 } from "@redrob-code/core/agent"
import { AppNodeBuilder } from "@redrob-code/core/effect/app-node-builder"
import { AbsolutePath } from "@redrob-code/core/schema"
import { SkillV2 } from "@redrob-code/core/skill"
import { SystemContext } from "@redrob-code/core/system-context"
import { DESCRIPTION_CAP, SkillGuidance, compact, render } from "@redrob-code/core/skill/guidance"
import { it } from "../lib/effect"

/** PROGRAM-v6 A2 E4: one line per skill, the description cut at 200 characters on a word boundary, same order. */

const build = AgentV2.ID.make("build")
const skill = (name: string, description: string) =>
  SkillV2.Info.make({
    name,
    description,
    location: AbsolutePath.make(path.resolve(`/skills/${name}/SKILL.md`)),
    content: `${name} guidance`,
  })

describe("compact", () => {
  test("keeps a short description whole and collapses its whitespace", () => {
    expect(compact("Build  applications\nwith Effect ")).toBe("Build applications with Effect")
    expect(DESCRIPTION_CAP).toBe(200)
  })

  test("cuts at the last word boundary at or before the cap", () => {
    const words = Array.from({ length: 60 }, (_, i) => `w${String(i).padStart(2, "0")}`).join(" ")
    expect(words.length).toBe(239)
    const cut = compact(words)
    expect(cut.length).toBeLessThanOrEqual(200)
    expect(cut).toHaveLength(199)
    expect(cut.endsWith("w49")).toBe(true)
    expect(words.startsWith(cut + " ")).toBe(true)
    // A space right at the cap keeps the full 200 characters.
    const exact = `${"a".repeat(200)} tail`
    expect(compact(exact)).toBe("a".repeat(200))
    // Korean text splits on its spaces too.
    const korean = `${"국문 보고서 작성 ".repeat(30)}마지막`
    const cutKo = compact(korean)
    expect(cutKo.length).toBeLessThanOrEqual(200)
    expect(korean.startsWith(cutKo + " ")).toBe(true)
  })

  test("a first word longer than the cap is cut hard at the cap", () => {
    expect(compact("x".repeat(250))).toBe("x".repeat(200))
  })

  test("a hard cut never splits a surrogate pair", () => {
    const cut = compact(`${"x".repeat(199)}😀tail`)
    expect(cut).toBe("x".repeat(199))
    expect(cut.isWellFormed()).toBe(true)
  })
})

describe("render", () => {
  test("one line per skill in the given order, after the fixed header", () => {
    expect(
      render([
        { name: "alpha", description: "First one" },
        { name: "kbd", description: "Korean  business\ndocuments" },
      ]),
    ).toBe(
      [
        "Skills provide specialized instructions and workflows for specific tasks.",
        "Use the skill tool to load a skill when a task matches its description.",
        "Available skills:",
        "- alpha: First one",
        "- kbd: Korean business documents",
      ].join("\n"),
    )
    expect(render([])).toContain("No skills are currently available.")
  })
})

describe("SkillGuidance compact list", () => {
  const long = `Use when the user asks for a Korean business report. ${"Detail ".repeat(40)}Trigger word: 사업계획서`
  const catalogue = [skill("zeta", "Last"), skill("kbd", long), skill("alpha", "First")]
  const layer = AppNodeBuilder.build(SkillGuidance.node, [
    [SkillV2.node, Layer.mock(SkillV2.Service, { list: () => Effect.succeed(catalogue) })],
  ])
  const agent = AgentV2.Info.make(AgentV2.Info.empty(build))

  it.effect("lists every permitted skill compactly, sorted, and the update uses the same render", () =>
    Effect.gen(function* () {
      const guidance = yield* SkillGuidance.Service
      const context = yield* guidance.load({ id: agent.id, info: agent })
      const initialized = yield* SystemContext.initialize(context)
      const lines = initialized.baseline.split("\n")
      expect(lines.slice(3)).toEqual([
        "- alpha: First",
        `- kbd: ${compact(long)}`,
        "- zeta: Last",
      ])
      expect(lines[4]!.length).toBeLessThanOrEqual("- kbd: ".length + 200)
      expect(initialized.baseline).not.toContain("사업계획서")
      expect(initialized.baseline).not.toContain("<skill>")
      const again = yield* guidance.load({ id: agent.id, info: agent }).pipe(Effect.flatMap(SystemContext.initialize))
      expect(again.baseline).toBe(initialized.baseline)
      const changed = yield* guidance
        .load({ id: agent.id, info: agent }, "kbd")
        .pipe(Effect.flatMap((next) => SystemContext.reconcile(next, initialized.snapshot)))
      if (changed._tag !== "Updated") throw new Error(`expected an update, got ${changed._tag}`)
      expect(changed.text).toContain("This list supersedes the previous available skills list.")
      expect(changed.text).toContain(`- kbd: ${compact(long)}`)
      expect(changed.text).not.toContain("- alpha: First")
    }).pipe(Effect.provide(layer)),
  )
})
