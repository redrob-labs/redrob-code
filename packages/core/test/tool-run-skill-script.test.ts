import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { BashTool } from "@redrob-code/core/tool/bash"
import { RunSkillScriptTool } from "@redrob-code/core/tool/run-skill-script"

const base = { skill: "korea-business-docs", script: "build.py" }

describe("RunSkillScriptTool input", () => {
  test("advertises timeout as an integer with no string branch", () => {
    const document = Schema.toJsonSchemaDocument(RunSkillScriptTool.Input)
    const timeout = (document.schema as { properties: Record<string, unknown> }).properties.timeout
    expect(timeout).toBeDefined()
    const text = JSON.stringify({ timeout, definitions: document.definitions })
    expect(text).not.toContain('"type":"string"')
    expect(text).toContain('"type":"integer"')
  })

  test("decodes an integer timeout and refuses strings, zero, negatives and fractions", () => {
    const decode = Schema.decodeUnknownSync(RunSkillScriptTool.Input)
    expect(decode({ ...base, timeout: 600 })).toEqual({ ...base, timeout: 600 })
    expect(decode(base)).toEqual(base)
    for (const timeout of ["600", 0, -5, 1.5]) expect(() => decode({ ...base, timeout })).toThrow()
  })

  test("defaults to 900 s and clamps to 1800 s independently of bash", () => {
    expect(RunSkillScriptTool.timeoutMs()).toBe(900_000)
    expect(RunSkillScriptTool.timeoutMs(600)).toBe(600_000)
    expect(RunSkillScriptTool.timeoutMs(5000)).toBe(1_800_000)
    expect(BashTool.DEFAULT_TIMEOUT_MS).toBe(120_000)
    expect(BashTool.MAX_TIMEOUT_MS).toBe(600_000)
  })
})
