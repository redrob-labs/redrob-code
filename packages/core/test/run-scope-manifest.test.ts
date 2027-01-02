import fs from "fs/promises"
import path from "path"
import { afterEach, describe, expect, test } from "bun:test"
import { RunScope } from "@redrob-code/core/permission/run-scope"
import { tmpdir } from "./fixture/tmpdir"

/** PROGRAM-v6 A4 M1: `RunScope.manifest` reads the verified manifest once, for the scope and for the run model. */

const DIGEST = "f".repeat(64)
let tmp: Awaited<ReturnType<typeof tmpdir>> | undefined

afterEach(async () => {
  await tmp?.[Symbol.asyncDispose]()
  tmp = undefined
  await fs.rm(RunScope.recordPath("kbd", DIGEST), { force: true })
})

async function install(manifest: Record<string, unknown>, record = true) {
  tmp = await tmpdir()
  const root = path.join(tmp.path, "kbd")
  await fs.mkdir(root, { recursive: true })
  const bytes = Buffer.from(JSON.stringify({ schema: 1, name: "kbd", version: "1.0.0", files: [], ...manifest }))
  await fs.writeFile(path.join(root, ".redrob-package.json"), bytes)
  await fs.writeFile(path.join(root, ".redrob-version"), "1.0.0")
  await fs.writeFile(path.join(root, ".redrob-digest"), `sha256:${DIGEST}`)
  if (record) {
    const file = RunScope.recordPath("kbd", DIGEST)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(
      file,
      JSON.stringify({
        schema: 1,
        digest: DIGEST,
        files: {
          ".redrob-package.json": RunScope.sha256(bytes),
          ".redrob-version": RunScope.sha256(Buffer.from("1.0.0")),
        },
      }),
    )
  }
  return root
}

describe("RunScope.manifest", () => {
  test("reads name, version, files, shell and a valid runModel from a verified install", async () => {
    const root = await install({
      files: [{ path: "scripts/run.py", sha256: "sha256:" + "a".repeat(64), bytes: 1 }],
      shell: "none",
      runModel: "claude-sonnet-5",
    })
    const found = RunScope.manifest("kbd", root, DIGEST)
    expect(found).toMatchObject({
      name: "kbd",
      version: "1.0.0",
      shell: "none",
      runModel: "claude-sonnet-5",
      files: [{ path: "scripts/run.py", sha256: "a".repeat(64) }],
    })
    expect(found?.install.has(RunScope.key(".redrob-package.json"))).toBe(true)
  })

  test("an absent or malformed runModel reads as none; the manifest is still usable", async () => {
    expect(RunScope.manifest("kbd", await install({}), DIGEST)?.runModel).toBeUndefined()
    await tmp?.[Symbol.asyncDispose]()
    for (const bad of ["Claude Sonnet", "-sonnet", "", 5, "x".repeat(62), "x".repeat(70), "sonnet/5"]) {
      const root = await install({ runModel: bad })
      const found = RunScope.manifest("kbd", root, DIGEST)
      expect(found).toBeDefined()
      expect(found?.runModel).toBeUndefined()
      await tmp?.[Symbol.asyncDispose]()
    }
    tmp = undefined
  })

  test("runModel follows the Console model-id rule: 1 to 61 characters", async () => {
    for (const good of ["a", "x".repeat(61)]) {
      expect(RunScope.manifest("kbd", await install({ runModel: good }), DIGEST)?.runModel).toBe(good)
      await tmp?.[Symbol.asyncDispose]()
    }
    tmp = undefined
  })

  test("no install record, a changed manifest or an unknown shell value gives no manifest", async () => {
    expect(RunScope.manifest("kbd", await install({ runModel: "claude-sonnet-5" }, false), DIGEST)).toBeUndefined()
    await tmp?.[Symbol.asyncDispose]()
    const root = await install({ runModel: "claude-sonnet-5" })
    await fs.appendFile(path.join(root, ".redrob-package.json"), " ")
    expect(RunScope.manifest("kbd", root, DIGEST)).toBeUndefined()
    await tmp?.[Symbol.asyncDispose]()
    expect(RunScope.manifest("kbd", await install({ shell: "maybe" }), DIGEST)).toBeUndefined()
  })

  test("fromPackage builds the same scope from the manifest, refusing another name or version", async () => {
    const root = await install({ files: [{ path: "scripts/run.py", sha256: "b".repeat(64), bytes: 1 }] })
    const input = { sessionId: "ses_m", skill: "kbd", version: "1.0.0", digest: DIGEST, root, entries: ["scripts/run.py"], maxScriptRuns: 5 }
    const scope = RunScope.fromPackage(input)
    expect(scope?.files.get(RunScope.key("scripts/run.py"))).toBe("b".repeat(64))
    expect(scope?.files.has(RunScope.key(".redrob-package.json"))).toBe(true)
    expect(scope?.files.has(RunScope.key(".redrob-digest"))).toBe(true)
    expect(RunScope.fromPackage({ ...input, version: "1.1.0" })).toBeUndefined()
    expect(RunScope.fromPackage({ ...input, skill: "other" })).toBeUndefined()
  })
})
