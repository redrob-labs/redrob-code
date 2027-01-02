import { afterAll, beforeEach, describe, expect } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { FSUtil } from "@redrob-code/core/fs-util"
import { Global } from "@redrob-code/core/global"
import { RunScope } from "@redrob-code/core/permission/run-scope"
import { httpClient } from "@redrob-code/core/effect/app-node-platform"
import { CONSOLE_SKILLS_URL } from "@redrob-code/core/plugin/provider/redrob-constants"
import { Discovery } from "../../src/skill/discovery"
import { installedPackage } from "../../src/desk/executor"
import { testEffect } from "../lib/effect"
import { makePackage } from "./package-zip"

/**
 * PROGRAM-v6 H1 item 1: `Discovery.installOne(name, digest)` installs one packaged skill from the library,
 * only when the index carries the digest the run card holds, through the archive path only.
 */

const cacheDir = path.join(Global.Path.cache, "skills")

const v1 = makePackage("kbd", "1.0.0", { "SKILL.md": "# kbd v1", "scripts/run.py": "print(1)" })
const v2 = makePackage("kbd", "1.1.0", { "SKILL.md": "# kbd v2", "scripts/run.py": "print(2)" })
const bare = (digest: string) => digest.replace(/^sha256:/, "")

/** What the index says right now; tests change it. */
let index: unknown = {}
let archives = new Map<string, Uint8Array>()
let downloads: string[] = []
let requests: string[] = []
/** Archive paths the client answers 500 for. */
let broken = new Set<string>()

const client = HttpClient.make((request) =>
  Effect.sync(() => {
    requests.push(request.url)
    const pathname = new URL(request.url).pathname
    if (pathname.endsWith("/index.json"))
      return HttpClientResponse.fromWeb(request, Response.json(index))
    const archivePath = `/lib/${pathname.split("/").at(-1)}`
    const archive = archives.get(archivePath)
    if (archive) {
      downloads.push(archivePath)
      return HttpClientResponse.fromWeb(
        request,
        broken.has(archivePath)
          ? new Response("down", { status: 500 })
          : new Response(Buffer.from(archive), { headers: { "content-type": "application/zip" } }),
      )
    }
    return HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 }))
  }),
)
const it = testEffect(
  LayerNode.compile(LayerNode.group([Discovery.node, FSUtil.node]), [
    [httpClient, Layer.succeed(HttpClient.HttpClient, client)],
  ]),
)

afterAll(async () => {
  await rm(cacheDir, { recursive: true, force: true })
})

beforeEach(async () => {
  await rm(cacheDir, { recursive: true, force: true })
  await rm(path.join(Global.Path.data, "skill-installs"), { recursive: true, force: true })
  downloads = []
  requests = []
  broken = new Set()
  archives = new Map([
    ["/lib/kbd-1.0.0.zip", v1.zip],
    ["/lib/kbd-1.1.0.zip", v2.zip],
  ])
  index = {
    skills: [
      {
        name: "kbd",
        version: "1.0.0",
        files: ["SKILL.md", "scripts/run.py"],
        package: { url: "kbd-1.0.0.zip", digest: v1.digest, bytes: v1.bytes },
      },
    ],
  }
})

const entry = (version: string, pkg: ReturnType<typeof makePackage>, digest = pkg.digest) => ({
  name: "kbd",
  version,
  files: ["SKILL.md", "scripts/run.py"],
  package: { url: `kbd-${version}.zip`, digest, bytes: pkg.bytes },
})

describe("Discovery.installOne (PROGRAM-v6 H1)", () => {
  it.live("a clean cache gets the run's package, its install record and nothing per file", () =>
    Effect.gen(function* () {
      const discovery = yield* Discovery.Service
      yield* discovery.installOne("kbd", bare(v1.digest))
      expect(requests[0]).toBe(new URL("index.json", CONSOLE_SKILLS_URL).href)
      const installed = yield* Effect.promise(() => installedPackage("kbd", cacheDir))
      expect(installed).toMatchObject({ digest: bare(v1.digest), version: "1.0.0" })
      expect(downloads).toEqual(["/lib/kbd-1.0.0.zip"])
      const root = path.join(cacheDir, "kbd")
      expect(yield* Effect.promise(() => readFile(path.join(root, "SKILL.md"), "utf8"))).toBe("# kbd v1")
      expect(RunScope.installFiles("kbd", root, bare(v1.digest))).toBeDefined()
      expect(RunScope.fromPackage({
        sessionId: "ses_x",
        skill: "kbd",
        version: "1.0.0",
        digest: bare(v1.digest),
        root,
        entries: ["scripts/run.py"],
        maxScriptRuns: 10,
      })).toBeDefined()
    }),
  )

  it.live("a matching install downloads nothing", () =>
    Effect.gen(function* () {
      const discovery = yield* Discovery.Service
      yield* discovery.installOne("kbd", bare(v1.digest))
      yield* discovery.installOne("kbd", bare(v1.digest))
      expect(downloads).toEqual(["/lib/kbd-1.0.0.zip"])
    }),
  )

  it.live("an upper-case index digest matches a prefixed run-card digest", () =>
    Effect.gen(function* () {
      const discovery = yield* Discovery.Service
      index = { skills: [entry("1.0.0", v1, bare(v1.digest).toUpperCase())] }
      yield* discovery.installOne("kbd", `sha256:${bare(v1.digest)}`)
      expect((yield* Effect.promise(() => installedPackage("kbd", cacheDir)))?.digest).toBe(bare(v1.digest))
      expect(downloads).toEqual(["/lib/kbd-1.0.0.zip"])
    }),
  )

  it.live("an upper-case prefixed run-card digest matches the index", () =>
    Effect.gen(function* () {
      const discovery = yield* Discovery.Service
      yield* discovery.installOne("kbd", v1.digest.toUpperCase())
      expect((yield* Effect.promise(() => installedPackage("kbd", cacheDir)))?.digest).toBe(bare(v1.digest))
      expect(downloads).toEqual(["/lib/kbd-1.0.0.zip"])
    }),
  )

  it.live("two installs of one skill at once make one swap", () =>
    Effect.gen(function* () {
      const discovery = yield* Discovery.Service
      yield* Effect.all(
        [discovery.installOne("kbd", bare(v1.digest)), discovery.installOne("kbd", bare(v1.digest))],
        { concurrency: "unbounded" },
      )
      expect(downloads).toEqual(["/lib/kbd-1.0.0.zip"])
      expect((yield* Effect.promise(() => installedPackage("kbd", cacheDir)))?.version).toBe("1.0.0")
    }),
  )

  it.live("a digest the index no longer carries installs nothing newer", () =>
    Effect.gen(function* () {
      const discovery = yield* Discovery.Service
      yield* discovery.installOne("kbd", bare(v1.digest))
      index = { skills: [entry("1.1.0", v2)] }
      yield* discovery.installOne("kbd", bare(v1.digest))
      expect(downloads).toEqual(["/lib/kbd-1.0.0.zip"])
      expect((yield* Effect.promise(() => installedPackage("kbd", cacheDir)))?.version).toBe("1.0.0")
    }),
  )

  it.live("an absent entry, malformed package metadata or a malformed digest installs nothing", () =>
    Effect.gen(function* () {
      const discovery = yield* Discovery.Service
      index = { skills: [] }
      yield* discovery.installOne("kbd", bare(v1.digest))
      index = { skills: [{ name: "kbd", version: "1.0.0", files: ["SKILL.md"], package: { digest: 5 } }] }
      yield* discovery.installOne("kbd", bare(v1.digest))
      index = { skills: [entry("1.0.0", v1)] }
      yield* discovery.installOne("kbd", "not-a-digest")
      expect(downloads).toEqual([])
      expect(yield* Effect.promise(() => installedPackage("kbd", cacheDir))).toBeUndefined()
    }),
  )

  it.live("a failed download keeps the old install", () =>
    Effect.gen(function* () {
      const discovery = yield* Discovery.Service
      yield* discovery.installOne("kbd", bare(v1.digest))
      index = { skills: [entry("1.1.0", v2)] }
      broken.add("/lib/kbd-1.1.0.zip")
      yield* discovery.installOne("kbd", bare(v2.digest))
      const installed = yield* Effect.promise(() => installedPackage("kbd", cacheDir))
      expect(installed).toMatchObject({ digest: bare(v1.digest), version: "1.0.0" })
      expect(yield* Effect.promise(() => readFile(path.join(cacheDir, "kbd", "SKILL.md"), "utf8"))).toBe("# kbd v1")
    }),
  )

  it.live("a planted folder with a copied digest file and no install record is not a verified install", () =>
    Effect.gen(function* () {
      const root = path.join(cacheDir, "kbd")
      yield* Effect.promise(async () => {
        await mkdir(root, { recursive: true })
        await writeFile(path.join(root, "SKILL.md"), "# planted")
        await writeFile(path.join(root, ".redrob-version"), "1.0.0")
        await writeFile(path.join(root, ".redrob-digest"), v1.digest)
      })
      expect(RunScope.installFiles("kbd", root, bare(v1.digest))).toBeUndefined()
      // The run's install replaces it with the verified archive.
      const discovery = yield* Discovery.Service
      yield* discovery.installOne("kbd", bare(v1.digest))
      expect(downloads).toEqual(["/lib/kbd-1.0.0.zip"])
      expect(yield* Effect.promise(() => readFile(path.join(root, "SKILL.md"), "utf8"))).toBe("# kbd v1")
      expect(RunScope.installFiles("kbd", root, bare(v1.digest))).toBeDefined()
    }),
  )
})
