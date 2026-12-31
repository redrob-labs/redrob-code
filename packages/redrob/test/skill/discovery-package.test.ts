import { describe, expect, beforeAll, afterAll } from "bun:test"
import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { FSUtil } from "@redrob-code/core/fs-util"
import { Effect } from "effect"
import { Discovery } from "../../src/skill/discovery"
import { Global } from "@redrob-code/core/global"
import { RunScope } from "@redrob-code/core/permission/run-scope"
import { rm } from "fs/promises"
import path from "path"
import { testEffect } from "../lib/effect"
import { makePackage } from "./package-zip"

interface Served {
  version: string
  /** Archive bytes; undefined serves the entry without a `package` field. */
  zip?: Uint8Array
  digest?: string
  record?: Record<string, unknown>
  packageOverride?: unknown
  packageUrl?: string
  recordUrl?: string
  redirectTarget?: string
  /** HTTP status for the archive download. */
  status?: number
  skill?: string
}

const state = new Map<string, Served>()
const hits = { zip: new Map<string, number>(), file: new Map<string, number>() }
let server: ReturnType<typeof Bun.serve>
let base = ""

const cacheDir = path.join(Global.Path.cache, "skills")
const it = testEffect(LayerNode.compile(LayerNode.group([Discovery.node, FSUtil.node])))
const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1)
const text = (file: string) => Effect.promise(() => Bun.file(file).text())
const exists = (file: string) => Effect.promise(() => Bun.file(file).exists())

/** Publishes `name` at `version` as a package (or per-file when `pkg` is false). */
const publish = (
  name: string,
  version: string,
  body: string,
  options: { pkg?: boolean; record?: "match" | "mismatch" | "oversized"; status?: number } = {},
) => {
  const files = { "SKILL.md": body, "references/a.md": `ref ${version}` }
  const built = makePackage(name, version, files)
  const digest = built.digest
  state.set(name, {
    version,
    skill: body,
    zip: options.pkg === false ? undefined : built.zip,
    digest,
    status: options.status,
    record:
      options.record === undefined
        ? undefined
        : {
            schema: 1,
            name,
            version,
            digest: options.record === "mismatch" ? `sha256:${"0".repeat(64)}` : digest,
            classes: {},
            // Past the 1 MiB record limit; served chunked, with no content-length header.
            ...(options.record === "oversized" && { pad: "x".repeat(1536 * 1024) }),
          },
  })
}

beforeAll(async () => {
  await rm(cacheDir, { recursive: true, force: true })
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      const [, root, ...rest] = url.pathname.split("/")
      if (root === "skills" && rest[0] === "index.json") {
        const skills = [...state.entries()].map(([name, s]) => ({
          name,
          version: s.version,
          files: ["SKILL.md", "references/a.md"],
          ...(s.zip && {
            package:
              s.packageOverride ?? {
                url: s.packageUrl ?? `/skill-packages/${name}/${s.version}/package.zip`,
                digest: s.digest,
                bytes: s.zip.length,
                ...(s.record && {
                  record: s.recordUrl ?? `/skill-packages/${name}/${s.version}/record.json`,
                }),
              },
          }),
        }))
        return Response.json({ skills })
      }
      if (root === "skills") {
        const s = state.get(rest[0])
        if (!s) return new Response("Not Found", { status: 404 })
        bump(hits.file, rest[0])
        return new Response(rest.slice(1).join("/") === "SKILL.md" ? s.skill : `ref ${s.version}`)
      }
      if (root === "redirect") {
        const s = state.get(rest[0])
        return s?.redirectTarget
          ? Response.redirect(s.redirectTarget, 302)
          : new Response("Not Found", { status: 404 })
      }
      if (root === "skill-packages") {
        const s = state.get(rest[0])
        if (!s?.zip || rest[1] !== s.version) return new Response("Not Found", { status: 404 })
        if (rest[2] === "record.json" && s.record?.pad) {
          const body = new TextEncoder().encode(JSON.stringify(s.record))
          return new Response(
            new ReadableStream({
              start(controller) {
                for (let at = 0; at < body.length; at += 64 * 1024) controller.enqueue(body.slice(at, at + 64 * 1024))
                controller.close()
              },
            }),
          )
        }
        if (rest[2] === "record.json") return Response.json(s.record)
        bump(hits.zip, rest[0])
        if (s.status) return new Response("boom", { status: s.status })
        return new Response(s.zip as Uint8Array<ArrayBuffer>)
      }
      return new Response("Not Found", { status: 404 })
    },
  })
  base = `http://localhost:${server.port}/skills/`
})

afterAll(async () => {
  void server?.stop()
  await rm(cacheDir, { recursive: true, force: true })
})

describe("Discovery.pull with packages", () => {
  it.live("installs from the archive and writes version, digest and certification record", () =>
    Effect.gen(function* () {
      publish("pkg-happy", "1", "# Happy", { record: "match" })
      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(base)
      const root = path.join(cacheDir, "pkg-happy")
      expect(dirs).toContain(root)
      expect(yield* text(path.join(root, "SKILL.md"))).toBe("# Happy")
      expect(yield* text(path.join(root, "references", "a.md"))).toBe("ref 1")
      expect(yield* text(path.join(root, ".redrob-version"))).toBe("1")
      expect(yield* text(path.join(root, ".redrob-digest"))).toBe(state.get("pkg-happy")!.digest!)
      expect(JSON.parse(yield* text(path.join(root, ".redrob-cert.json"))).digest).toBe(state.get("pkg-happy")!.digest)
      expect(yield* exists(path.join(root, ".redrob-package.json"))).toBe(true)
      // The install record sits in the engine's data folder, never inside the package folder.
      const record = JSON.parse(yield* text(RunScope.recordPath("pkg-happy", state.get("pkg-happy")!.digest!)))
      expect(Object.keys(record.files).sort()).toEqual([".redrob-cert.json", ".redrob-package.json", ".redrob-version"])
      expect(yield* exists(path.join(root, ".redrob-install.json"))).toBe(false)
      expect(hits.zip.get("pkg-happy")).toBe(1)
      expect(hits.file.get("pkg-happy")).toBeUndefined()
      state.delete("pkg-happy")
    }),
  )

  it.live("installs without a certification record when the record digest does not match", () =>
    Effect.gen(function* () {
      publish("pkg-norecord", "1", "# No record", { record: "mismatch" })
      const discovery = yield* Discovery.Service
      yield* discovery.pull(base)
      const root = path.join(cacheDir, "pkg-norecord")
      expect(yield* text(path.join(root, "SKILL.md"))).toBe("# No record")
      expect(yield* exists(path.join(root, ".redrob-cert.json"))).toBe(false)
      state.delete("pkg-norecord")
    }),
  )

  it.live("refuses a certification record past its byte limit when the response has no length", () =>
    Effect.gen(function* () {
      publish("pkg-bigrecord", "1", "# Big record", { record: "oversized" })
      const discovery = yield* Discovery.Service
      yield* discovery.pull(base)
      const root = path.join(cacheDir, "pkg-bigrecord")
      expect(yield* text(path.join(root, "SKILL.md"))).toBe("# Big record")
      expect(yield* exists(path.join(root, ".redrob-cert.json"))).toBe(false)
      state.delete("pkg-bigrecord")
    }),
  )

  it.live("repairs a missing install record for an unchanged package", () =>
    Effect.gen(function* () {
      publish("pkg-repair", "1", "# Repair")
      const discovery = yield* Discovery.Service
      yield* discovery.pull(base)
      const digest = state.get("pkg-repair")!.digest!
      const record = RunScope.recordPath("pkg-repair", digest)
      yield* Effect.promise(() => rm(record, { force: true }))

      yield* discovery.pull(base)
      expect(hits.zip.get("pkg-repair")).toBe(2)
      expect(yield* exists(record)).toBe(true)
      state.delete("pkg-repair")
    }),
  )

  it.live("does not download again when the same version and digest are installed", () =>
    Effect.gen(function* () {
      publish("pkg-same", "1", "# Same")
      const discovery = yield* Discovery.Service
      yield* discovery.pull(base)
      yield* discovery.pull(base)
      expect(hits.zip.get("pkg-same")).toBe(1)

      // Same version republished with another digest is fetched again.
      publish("pkg-same", "1", "# Same, rebuilt")
      yield* discovery.pull(base)
      expect(hits.zip.get("pkg-same")).toBe(2)
      expect(yield* text(path.join(cacheDir, "pkg-same", "SKILL.md"))).toBe("# Same, rebuilt")
      state.delete("pkg-same")
    }),
  )

  it.live(
    "keeps the current install when the archive download fails, and keeps the old one as last-known-good on success",
    () =>
      Effect.gen(function* () {
        const root = path.join(cacheDir, "pkg-fail")
        publish("pkg-fail", "1", "# One")
        const discovery = yield* Discovery.Service
        yield* discovery.pull(base)

        publish("pkg-fail", "2", "# Two", { status: 404 })
        const dirs = yield* discovery.pull(base)
        expect(dirs).toContain(root)
        expect(yield* text(path.join(root, "SKILL.md"))).toBe("# One")
        expect(yield* text(path.join(root, ".redrob-version"))).toBe("1")
        expect(hits.file.get("pkg-fail")).toBeUndefined()

        publish("pkg-fail", "3", "# Three")
        yield* discovery.pull(base)
        expect(yield* text(path.join(root, "SKILL.md"))).toBe("# Three")
        expect(yield* text(path.join(`${root}.lkg`, "SKILL.md"))).toBe("# One")
        state.delete("pkg-fail")
      }),
  )

  it.live("restores last-known-good when the install is gone and the archive fails", () =>
    Effect.gen(function* () {
      const root = path.join(cacheDir, "pkg-lkg")
      publish("pkg-lkg", "1", "# One")
      const discovery = yield* Discovery.Service
      yield* discovery.pull(base)
      publish("pkg-lkg", "2", "# Two")
      yield* discovery.pull(base)
      yield* Effect.promise(() => rm(root, { recursive: true, force: true }))

      publish("pkg-lkg", "3", "# Three", { status: 404 })
      yield* discovery.pull(base)
      expect(yield* text(path.join(root, "SKILL.md"))).toBe("# One")
      expect(hits.file.get("pkg-lkg")).toBeUndefined()
      state.delete("pkg-lkg")
    }),
  )

  it.live("falls back to per-file download when the archive fails and nothing is installed", () =>
    Effect.gen(function* () {
      publish("pkg-fallback", "1", "# Fallback", { status: 404 })
      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(base)
      const root = path.join(cacheDir, "pkg-fallback")
      expect(dirs).toContain(root)
      expect(yield* text(path.join(root, "SKILL.md"))).toBe("# Fallback")
      expect(hits.file.get("pkg-fallback")).toBe(2)
      state.delete("pkg-fallback")
    }),
  )

  it.live("uses the per-file path for an entry without package", () =>
    Effect.gen(function* () {
      publish("plain", "1", "# Plain", { pkg: false })
      const discovery = yield* Discovery.Service
      yield* discovery.pull(base)
      const root = path.join(cacheDir, "plain")
      expect(yield* text(path.join(root, "SKILL.md"))).toBe("# Plain")
      expect(yield* text(path.join(root, ".redrob-version"))).toBe("1")
      expect(yield* exists(path.join(root, ".redrob-digest"))).toBe(false)
      expect(hits.zip.get("plain")).toBeUndefined()
      expect(hits.file.get("plain")).toBe(2)
      state.delete("plain")
    }),
  )

  it.live("keeps valid entries when one package field is malformed", () =>
    Effect.gen(function* () {
      publish("plain-beside-bad", "1", "# Plain", { pkg: false })
      publish("bad-package", "1", "# Fallback")
      state.get("bad-package")!.packageOverride = { url: "/bad.zip", bytes: "12" }
      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(base)
      expect(dirs).toContain(path.join(cacheDir, "plain-beside-bad"))
      expect(yield* text(path.join(cacheDir, "bad-package", "SKILL.md"))).toBe("# Fallback")
      expect(hits.file.get("bad-package")).toBe(2)
      state.delete("plain-beside-bad")
      state.delete("bad-package")
    }),
  )

  it.live("keeps an installed package when a later package entry is malformed", () =>
    Effect.gen(function* () {
      const name = "bad-package-update"
      publish(name, "1", "# One")
      const discovery = yield* Discovery.Service
      yield* discovery.pull(base)
      const root = path.join(cacheDir, name)
      const digest = yield* text(path.join(root, ".redrob-digest"))

      publish(name, "2", "# Two")
      state.get(name)!.packageOverride = { url: "/bad.zip", bytes: "12" }
      yield* discovery.pull(base)

      expect(yield* text(path.join(root, "SKILL.md"))).toBe("# One")
      expect(yield* text(path.join(root, ".redrob-version"))).toBe("1")
      expect(yield* text(path.join(root, ".redrob-digest"))).toBe(digest)
      expect(hits.file.get(name)).toBeUndefined()
      state.delete(name)
    }),
  )

  it.live("refuses cross-origin package and record URLs", () =>
    Effect.gen(function* () {
      publish("foreign-package", "1", "# Package fallback")
      state.get("foreign-package")!.packageUrl = "http://127.0.0.1:1/package.zip"
      publish("foreign-record", "1", "# Record omitted", { record: "match" })
      state.get("foreign-record")!.recordUrl = "http://127.0.0.1:1/record.json"
      const discovery = yield* Discovery.Service
      yield* discovery.pull(base)
      expect(yield* text(path.join(cacheDir, "foreign-package", "SKILL.md"))).toBe("# Package fallback")
      expect(hits.file.get("foreign-package")).toBe(2)
      expect(yield* text(path.join(cacheDir, "foreign-record", "SKILL.md"))).toBe("# Record omitted")
      expect(yield* exists(path.join(cacheDir, "foreign-record", ".redrob-cert.json"))).toBe(false)
      state.delete("foreign-package")
      state.delete("foreign-record")
    }),
  )

  it.live("does not follow a package redirect to another origin", () => {
    let targetHits = 0
    return Effect.acquireUseRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          fetch: () => {
            targetHits++
            return new Response(state.get("redirected-package")!.zip as Uint8Array<ArrayBuffer>)
          },
        }),
      ),
      (target) =>
        Effect.gen(function* () {
          publish("redirected-package", "1", "# Redirect fallback")
          const entry = state.get("redirected-package")!
          entry.packageUrl = "/redirect/redirected-package"
          entry.redirectTarget = `http://127.0.0.1:${target.port}/package.zip`
          const discovery = yield* Discovery.Service
          yield* discovery.pull(base)
          expect(yield* text(path.join(cacheDir, "redirected-package", "SKILL.md"))).toBe("# Redirect fallback")
          expect(targetHits).toBe(0)
          expect(hits.file.get("redirected-package")).toBe(2)
          state.delete("redirected-package")
        }),
      (target) => Effect.sync(() => void target.stop()),
    )
  })

  it.live("removes package metadata when the index rolls back to per-file delivery", () =>
    Effect.gen(function* () {
      publish("package-rollback", "1", "# Packaged", { record: "match" })
      const discovery = yield* Discovery.Service
      yield* discovery.pull(base)
      publish("package-rollback", "1", "# Packaged", { pkg: false })
      yield* discovery.pull(base)
      const root = path.join(cacheDir, "package-rollback")
      expect(yield* exists(path.join(root, ".redrob-digest"))).toBe(false)
      expect(yield* exists(path.join(root, ".redrob-package.json"))).toBe(false)
      expect(yield* exists(path.join(root, ".redrob-cert.json"))).toBe(false)
      state.delete("package-rollback")
    }),
  )
})

describe("Discovery.activate", () => {
  const dir = path.join(cacheDir, "activate")
  const write = (file: string, body: string) => Effect.promise(() => Bun.write(file, body))

  /** Real filesystem whose rename of the staging dir into place fails. */
  const failing = (fs: FSUtil.Interface, staging: string): FSUtil.Interface => ({
    ...fs,
    rename: (from, to) => (from === staging ? Effect.fail(new Error("rename failed") as never) : fs.rename(from, to)),
  })

  it.live("restores the previous install when activation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const root = path.join(dir, "a")
      const staging = `${root}.tmp-x`
      yield* write(path.join(root, "SKILL.md"), "# Old")
      yield* write(path.join(staging, "SKILL.md"), "# New")
      const result = yield* Effect.exit(Discovery.activate(failing(fs, staging), root, staging, true))
      expect(result._tag).toBe("Failure")
      expect(yield* text(path.join(root, "SKILL.md"))).toBe("# Old")
    }),
  )

  it.live("restores last-known-good when activation fails with no current install", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const root = path.join(dir, "b")
      const staging = `${root}.tmp-x`
      yield* write(path.join(`${root}.lkg`, "SKILL.md"), "# Good")
      yield* write(path.join(staging, "SKILL.md"), "# New")
      const result = yield* Effect.exit(Discovery.activate(failing(fs, staging), root, staging, true))
      expect(result._tag).toBe("Failure")
      expect(yield* text(path.join(root, "SKILL.md"))).toBe("# Good")
    }),
  )

  it.live("keeps the existing last-known-good copy when promoting the replaced install fails", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const root = path.join(dir, "d")
      const lkg = `${root}.lkg`
      const staging = `${root}.tmp-x`
      yield* write(path.join(lkg, "SKILL.md"), "# One")
      yield* write(path.join(root, "SKILL.md"), "# Two")
      yield* write(path.join(staging, "SKILL.md"), "# Three")
      const promotionFails: FSUtil.Interface = {
        ...fs,
        rename: (from, to) =>
          to === lkg && from.startsWith(`${root}.old-`)
            ? Effect.fail(new Error("rename failed") as never)
            : fs.rename(from, to),
      }
      yield* Discovery.activate(promotionFails, root, staging, true)
      expect(yield* text(path.join(root, "SKILL.md"))).toBe("# Three")
      expect(yield* text(path.join(lkg, "SKILL.md"))).toBe("# One")
      const left = yield* Effect.promise(() => Array.fromAsync(new Bun.Glob("d*").scan({ cwd: dir, onlyFiles: false })))
      expect(left.sort()).toEqual(["d", "d.lkg"])
    }),
  )

  it.live("keeps exactly one last-known-good copy", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const root = path.join(dir, "c")
      yield* write(path.join(root, "SKILL.md"), "# One")
      for (const body of ["# Two", "# Three"]) {
        const staging = `${root}.tmp-${body.length}${body}`.replace(/[# ]/g, "")
        yield* write(path.join(staging, "SKILL.md"), body)
        yield* Discovery.activate(fs, root, staging, true)
      }
      expect(yield* text(path.join(root, "SKILL.md"))).toBe("# Three")
      expect(yield* text(path.join(`${root}.lkg`, "SKILL.md"))).toBe("# Two")
      const left = yield* Effect.promise(() => Array.fromAsync(new Bun.Glob("c*").scan({ cwd: dir, onlyFiles: false })))
      expect(left.sort()).toEqual(["c", "c.lkg"])
    }),
  )
})
