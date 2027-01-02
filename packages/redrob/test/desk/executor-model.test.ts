import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { RunScope } from "@redrob-code/core/permission/run-scope"
import type { InstalledPackage } from "../../src/desk/executor"
import type { ModelPrices } from "../../src/desk/run-model"
import { machine } from "../../src/desk/settings"
import { DIGEST, claim, cleanup, fakeChat, fakeDaemon, runner, wakeAndSettle } from "./executor-fake"

/** PROGRAM-v6 A4 M1, engine side: the session is created with the manifest's model only when every check holds. */

const listing: ModelPrices = {
  "claude-opus-5-5": { input: 5, output: 25 },
  "claude-sonnet-5": { input: 3, output: 15 },
  "gpt-5.6-sol": { input: 5, output: 30 },
}

let root = ""
let pkgRoot = ""
afterEach(async () => {
  await cleanup(root)
  if (pkgRoot) await rm(pkgRoot, { recursive: true, force: true })
  await rm(RunScope.recordPath("kbd", DIGEST), { force: true })
})

/** A verified install of `kbd` at a temp root: manifest (with `runModel` when given), digest file, version, record. */
async function install(manifest: Record<string, unknown>, skillMd = "# kbd"): Promise<InstalledPackage> {
  if (pkgRoot) await rm(pkgRoot, { recursive: true, force: true })
  pkgRoot = await mkdtemp(path.join(tmpdir(), "kbd-pkg-"))
  await mkdir(path.join(pkgRoot, "scripts"), { recursive: true })
  const bytes = Buffer.from(JSON.stringify({ schema: 1, name: "kbd", version: "1.0.0", files: [], ...manifest }))
  await writeFile(path.join(pkgRoot, ".redrob-package.json"), bytes)
  await writeFile(path.join(pkgRoot, ".redrob-version"), "1.0.0")
  await writeFile(path.join(pkgRoot, ".redrob-digest"), `sha256:${DIGEST}`)
  await writeFile(path.join(pkgRoot, "SKILL.md"), skillMd)
  const record = RunScope.recordPath("kbd", DIGEST)
  await mkdir(path.dirname(record), { recursive: true })
  await writeFile(
    record,
    JSON.stringify({
      schema: 1,
      digest: DIGEST,
      files: {
        ".redrob-package.json": RunScope.sha256(bytes),
        ".redrob-version": RunScope.sha256(Buffer.from("1.0.0")),
      },
    }),
  )
  return { root: pkgRoot, digest: DIGEST, version: "1.0.0" }
}

async function createdWith(
  manifest: Record<string, unknown>,
  options: {
    grantAccepted?: boolean
    version?: string
    models?: () => Promise<ModelPrices | undefined>
    /** SKILL.md text in the install, as the index and the V2 per-file copy serve it. */
    skillMd?: string
  } = {},
) {
  await machine()
  const pkg = await install(manifest, options.skillMd)
  const answer = { ...claim, grantAccepted: options.grantAccepted ?? true, skill: { ...claim.skill, version: options.version ?? "1.0.0" } }
  const server = fakeChat(() => answer)
  const { daemon, session } = fakeDaemon(server.calls, async () => undefined)
  const made = await runner(server.chat, daemon, { pkg: () => pkg, models: options.models ?? (async () => listing) })
  root = made.root
  await wakeAndSettle(made.r)
  expect(server.finishes[0]).toMatchObject({ status: "done" })
  return session.created[0] as { model?: unknown }
}

describe("executor run model (PROGRAM-v6 M1)", () => {
  test("a listed cheaper model named by the verified manifest is passed at session create", async () => {
    const body = await createdWith({ runModel: "claude-sonnet-5" })
    expect(body.model).toEqual({ providerID: "redrob", id: "claude-sonnet-5" })
  })

  test("no runModel explicitly selects the priced default", async () => {
    expect((await createdWith({})).model).toEqual({ providerID: "redrob", id: "claude-opus-5-5" })
  })

  test("an invalid, unlisted or pricier model explicitly selects the priced default", async () => {
    expect((await createdWith({ runModel: "Claude Sonnet" })).model).toEqual({
      providerID: "redrob",
      id: "claude-opus-5-5",
    })
    await cleanup(root)
    expect((await createdWith({ runModel: "claude-haiku-9" })).model).toEqual({
      providerID: "redrob",
      id: "claude-opus-5-5",
    })
    await cleanup(root)
    expect((await createdWith({ runModel: "gpt-5.6-sol" })).model).toEqual({
      providerID: "redrob",
      id: "claude-opus-5-5",
    })
  })

  test("an unavailable listing explicitly selects the default", async () => {
    expect((await createdWith({ runModel: "claude-sonnet-5" }, { models: async () => undefined })).model).toEqual({
      providerID: "redrob",
      id: "claude-opus-5-5",
    })
    await cleanup(root)
    expect(
      (await createdWith({ runModel: "claude-sonnet-5" }, { models: async () => Promise.reject(new Error("down")) }))
        .model,
    ).toEqual({ providerID: "redrob", id: "claude-opus-5-5" })
  })

  test("an index entry that differs from the manifest is ignored; only the verified manifest names the model", async () => {
    const indexed = (model: string) => `---\nname: kbd\nmetadata:\n  run_model: ${model}\n---\n# kbd`
    expect((await createdWith({}, { skillMd: indexed("claude-sonnet-5") })).model).toEqual({
      providerID: "redrob",
      id: "claude-opus-5-5",
    })
    await cleanup(root)
    expect(
      (await createdWith({ runModel: "claude-sonnet-5" }, { skillMd: indexed("claude-opus-5-5") })).model,
    ).toEqual({ providerID: "redrob", id: "claude-sonnet-5" })
  })

  test("a rejected grant or manifest version explicitly selects the default", async () => {
    expect((await createdWith({ runModel: "claude-sonnet-5" }, { grantAccepted: false })).model).toEqual({
      providerID: "redrob",
      id: "claude-opus-5-5",
    })
    await cleanup(root)
    expect((await createdWith({ runModel: "claude-sonnet-5" }, { version: "1.1.0" })).model).toEqual({
      providerID: "redrob",
      id: "claude-opus-5-5",
    })
  })
})
