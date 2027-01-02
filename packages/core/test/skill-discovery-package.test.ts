import fs from "fs/promises"
import path from "path"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { AppNodeBuilder } from "@redrob-code/core/effect/app-node-builder"
import { LayerNodePlatform } from "@redrob-code/core/effect/app-node-platform"
import { Global } from "@redrob-code/core/global"
import { RunScope } from "@redrob-code/core/permission/run-scope"
import { SkillDiscovery } from "@redrob-code/core/skill/discovery"
import { tmpdir } from "./fixture/tmpdir"

/**
 * PROGRAM-v6 H1 item 5: a packaged skill whose verified hand-off install carries the index's current digest is
 * listed from that install; otherwise V2 downloads its own copy as today.
 */

const base = "https://skills.example.test/catalog/"
const DIGEST = "c".repeat(64)
const NEWER = "d".repeat(64)

async function pull(skills: unknown[], files: Record<string, string>, cache: string) {
  const requests: string[] = []
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request.url)
        const body = request.url === `${base}index.json` ? JSON.stringify({ skills }) : files[request.url]
        return HttpClientResponse.fromWeb(
          request,
          new Response(body ?? "Not Found", { status: body === undefined ? 404 : 200 }),
        )
      }),
    ),
  )
  const layer = AppNodeBuilder.build(SkillDiscovery.node, [
    [LayerNodePlatform.httpClient, http],
    [Global.node, Global.layerWith({ cache })],
  ])
  const directories = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* SkillDiscovery.Service).pull(base)
    }).pipe(Effect.provide(layer)),
  )
  return { requests, directories }
}

/** A V1 package install at `<cache>/skills/kbd` with its install record, as redrob skill/discovery.ts writes it. */
async function installV1(cache: string, digest: string, record: boolean) {
  const root = path.join(cache, "skills", "kbd")
  await fs.mkdir(root, { recursive: true })
  const manifest = JSON.stringify({ schema: 1, name: "kbd", version: "1.0.0", files: [] })
  await fs.writeFile(path.join(root, "SKILL.md"), "---\nname: kbd\n---\n# installed")
  await fs.writeFile(path.join(root, ".redrob-package.json"), manifest)
  await fs.writeFile(path.join(root, ".redrob-version"), "1.0.0")
  await fs.writeFile(path.join(root, ".redrob-digest"), `sha256:${digest}`)
  if (!record) return root
  const file = RunScope.recordPath("kbd", digest)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(
    file,
    JSON.stringify({
      schema: 1,
      digest,
      files: {
        ".redrob-package.json": RunScope.sha256(Buffer.from(manifest)),
        ".redrob-version": RunScope.sha256(Buffer.from("1.0.0")),
      },
    }),
  )
  return root
}

const entry = (digest: string) => ({
  name: "kbd",
  version: "1.0.0",
  files: ["SKILL.md"],
  package: { url: "kbd.zip", digest: `sha256:${digest}`, bytes: 10 },
})
const skillFile = { [`${base}kbd/SKILL.md`]: "# per-file copy" }

let tmp: Awaited<ReturnType<typeof tmpdir>> | undefined
afterEach(async () => {
  await tmp?.[Symbol.asyncDispose]()
  tmp = undefined
  await fs.rm(path.join(Global.Path.data, "skill-installs"), { recursive: true, force: true })
})

describe("SkillDiscovery.pull with package entries (PROGRAM-v6 H1 item 5)", () => {
  test("a current verified install is listed and no file is downloaded", async () => {
    tmp = await tmpdir()
    const root = await installV1(tmp.path, DIGEST, true)
    const result = await pull([entry(DIGEST)], skillFile, tmp.path)
    expect(result.directories.map(String)).toEqual([root])
    expect(result.requests).toEqual([`${base}index.json`])
  })

  test("a newer index digest downloads the per-file copy as today", async () => {
    tmp = await tmpdir()
    const root = await installV1(tmp.path, DIGEST, true)
    const result = await pull([entry(NEWER)], skillFile, tmp.path)
    expect(result.directories).toHaveLength(1)
    expect(result.directories[0]).not.toBe(root)
    expect(result.requests).toContain(`${base}kbd/SKILL.md`)
    expect(await fs.readFile(path.join(result.directories[0]!, "SKILL.md"), "utf8")).toBe("# per-file copy")
  })

  test("a planted folder with a copied digest file and no install record is never listed", async () => {
    tmp = await tmpdir()
    const root = await installV1(tmp.path, DIGEST, false)
    const result = await pull([entry(DIGEST)], skillFile, tmp.path)
    expect(result.directories).toHaveLength(1)
    expect(result.directories[0]).not.toBe(root)
    expect(result.requests).toContain(`${base}kbd/SKILL.md`)
  })

  test("malformed package metadata downloads as today", async () => {
    tmp = await tmpdir()
    await installV1(tmp.path, DIGEST, true)
    const result = await pull([{ ...entry(DIGEST), package: "?" }], skillFile, tmp.path)
    expect(result.directories).toHaveLength(1)
    expect(result.requests).toContain(`${base}kbd/SKILL.md`)
  })
})
