import { LayerNode } from "@redrob-code/core/effect/layer-node"
import { httpClient, path } from "@redrob-code/core/effect/app-node-platform"
import { NodePath } from "@effect/platform-node"
import { Effect, Layer, Path, Schema, Context, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { withTransientReadRetry } from "@/util/effect-http-client"
import { KeyedMutex } from "@redrob-code/core/effect/keyed-mutex"
import { FSUtil } from "@redrob-code/core/fs-util"
import { Global } from "@redrob-code/core/global"
import { RunScope } from "@redrob-code/core/permission/run-scope"
import { CONSOLE_SKILLS_URL } from "@redrob-code/core/plugin/provider/redrob-constants"
import { Package } from "./package"

const skillConcurrency = 4
const attempt = <A>(f: () => A) => Effect.try({ try: f, catch: (error) => error })
const fileConcurrency = 8

/** A digest as the run card carries it: bare lower-case 64-hex, with any `sha256:` prefix dropped. */
const bareDigest = (value: string) => {
  const raw = value.trim().replace(/^sha256:/i, "").toLowerCase()
  return /^[0-9a-f]{64}$/.test(raw) ? raw : undefined
}

class IndexPackage extends Schema.Class<IndexPackage>("IndexPackage")({
  url: Schema.String,
  digest: Schema.String,
  bytes: Schema.Number,
  record: Schema.optional(Schema.String),
}) {}

class IndexSkill extends Schema.Class<IndexSkill>("IndexSkill")({
  name: Schema.String,
  files: Schema.Array(Schema.String),
  version: Schema.optional(Schema.String),
  package: Schema.optional(Schema.Unknown),
}) {}

class Index extends Schema.Class<Index>("Index")({
  skills: Schema.Array(IndexSkill),
}) {}

export interface Interface {
  readonly pull: (url: string) => Effect.Effect<string[]>
  /**
   * Installs one packaged skill from the console library (PROGRAM-v6 H1): the index entry named `name`
   * must carry the bare digest the run card holds, and only the archive path runs (verify, stage, swap,
   * last-known-good kept). Installs of one skill run one after another. A missing entry, another
   * digest or a failed download installs nothing; the caller re-reads the install afterwards.
   */
  readonly installOne: (name: string, digest: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@redrob/SkillDiscovery") {}

/**
 * Swaps a staged skill dir into place without interruption. With `keep`, the replaced install
 * becomes `<root>.lkg` (one copy) and is restored when activation fails with no install left.
 */
export const activate = Effect.fn("Discovery.activate")(function* (
  fs: FSUtil.Interface,
  root: string,
  staging: string,
  keep: boolean,
) {
  const backup = `${root}.old-${crypto.randomUUID()}`
  const lkg = `${root}.lkg`
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const cached = yield* fs.exists(root).pipe(Effect.orDie)
      if (cached) yield* fs.rename(root, backup)
      yield* fs.rename(staging, root).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (cached)
              yield* fs.rename(backup, root).pipe(
                Effect.catch((restoreError) =>
                  Effect.logWarning("could not restore the previous skill install", { root, error: restoreError }),
                ),
              )
            else if (keep && (yield* fs.exists(lkg).pipe(Effect.orDie)))
              yield* fs.rename(lkg, root).pipe(
                Effect.catch((restoreError) =>
                  Effect.logWarning("could not restore last-known-good", { root, error: restoreError }),
                ),
              )
            return yield* Effect.fail(error)
          }),
        ),
      )
      if (!cached) return
      if (!keep) return yield* fs.remove(backup, { recursive: true, force: true }).pipe(Effect.ignore)
      // The old last-known-good is set aside, not deleted, until the replaced install is promoted.
      const prior = `${lkg}.old-${crypto.randomUUID()}`
      const moved = yield* fs.rename(lkg, prior).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
      const promoted = yield* fs.rename(backup, lkg).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
      if (moved && !promoted) yield* fs.rename(prior, lkg).pipe(Effect.ignore)
      if (!promoted) yield* Effect.logWarning("could not keep the replaced skill install as last-known-good", { root })
      yield* fs.remove(promoted ? prior : backup, { recursive: true, force: true }).pipe(Effect.ignore)
    }),
  )
})

const layer: Layer.Layer<Service, never, FSUtil.Service | Path.Path | HttpClient.HttpClient> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const path = yield* Path.Path
    const http = HttpClient.filterStatusOk(withTransientReadRetry(yield* HttpClient.HttpClient))
    const cache = path.join(Global.Path.cache, "skills")

    const download = Effect.fn("Discovery.download")(function* (url: string, dest: string) {
      if (yield* fs.exists(dest).pipe(Effect.orDie)) return true

      return yield* HttpClientRequest.get(url).pipe(
        http.execute,
        Effect.flatMap((res) => res.arrayBuffer),
        Effect.flatMap((body) => fs.writeWithDirs(dest, new Uint8Array(body))),
        Effect.as(true),
        Effect.catch((err) => Effect.logError("failed to download", { url: url, error: err }).pipe(Effect.as(false))),
      )
    })

    const fetchBytes = Effect.fn("Discovery.fetchBytes")(function* (url: string, limit: number) {
      const res = yield* http.execute(HttpClientRequest.get(url)).pipe(
        // Every redirect is refused, same-origin too: published packages are static files that never redirect.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      )
      const length = res.headers["content-length"]
      const over = () => Effect.fail(new Package.PackageError("compressed-bytes", `${length ?? "stream"} > ${limit}`))
      if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > limit)) return yield* over()
      // The header is optional and can lie, so the body itself is read with a cap, never buffered whole first.
      const chunks: Uint8Array[] = []
      let size = 0
      yield* res.stream.pipe(
        Stream.runForEach((chunk) => {
          size += chunk.length
          if (size > limit) return over()
          chunks.push(chunk)
          return Effect.void
        }),
      )
      return Buffer.concat(chunks)
    })

    /** Resolves an origin-relative package URL; anything outside the index origin is refused. */
    const resolve = (ref: string, index: string) => {
      const url = new URL(ref, index)
      if (url.origin !== new URL(index).origin) throw new Package.PackageError("origin", ref)
      return url.href
    }

    // Today's per-file path, unchanged.
    const pullFiles = Effect.fn("Discovery.pullFiles")(function* (skill: IndexSkill, root: string, host: string) {
      const versionFile = path.join(root, ".redrob-version")
      const version = skill.version
      const current =
        version === undefined
          ? undefined
          : yield* fs.readFileStringSafe(versionFile).pipe(Effect.catch(() => Effect.succeed(undefined)))

      if (version === undefined || current === version) {
        yield* Effect.forEach(
          Package.ARCHIVE_ONLY_FILES,
          (file) => fs.remove(path.join(root, file), { force: true }).pipe(Effect.ignore),
          { discard: true },
        )
        yield* Effect.forEach(
          skill.files,
          (file) => download(new URL(file, `${host}/${skill.name}/`).href, path.join(root, file)),
          { concurrency: fileConcurrency, discard: true },
        )
        return
      }
      const staging = `${root}.tmp-${crypto.randomUUID()}`
      yield* Effect.gen(function* () {
        const downloaded = yield* Effect.forEach(
          skill.files,
          (file) => download(new URL(file, `${host}/${skill.name}/`).href, path.join(staging, file)),
          { concurrency: fileConcurrency },
        )
        if (!downloaded.every(Boolean)) return
        if (!(yield* fs.exists(path.join(staging, "SKILL.md")).pipe(Effect.orDie))) return
        yield* fs.writeFileString(path.join(staging, ".redrob-version"), version)
        yield* activate(fs, root, staging, false)
      }).pipe(
        Effect.catch((error) => Effect.logError("failed to refresh skill", { skill: skill.name, error })),
        Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
      )
    })

    // Archive path (contract C-PKG 6): one verified download, fresh staging, atomic swap, last-known-good kept.
    const pullPackage = Effect.fn("Discovery.pullPackage")(function* (
      skill: IndexSkill,
      pkg: IndexPackage,
      version: string,
      root: string,
      index: string,
    ) {
      const packageDigest = bareDigest(pkg.digest) ?? pkg.digest
      const current = yield* fs
        .readFileStringSafe(path.join(root, ".redrob-version"))
        .pipe(Effect.orElseSucceed(() => undefined))
      const digest = yield* fs
        .readFileStringSafe(path.join(root, ".redrob-digest"))
        .pipe(Effect.orElseSucceed(() => undefined))
      const wanted = bareDigest(packageDigest)
      if (
        current === version &&
        wanted !== undefined &&
        digest !== undefined &&
        bareDigest(digest) === wanted &&
        (yield* fs.existsSafe(path.join(root, "SKILL.md"))) &&
        (yield* fs.existsSafe(RunScope.recordPath(skill.name, packageDigest)))
      )
        return

      const staging = `${root}.tmp-${crypto.randomUUID()}`
      yield* Effect.gen(function* () {
        const bytes = yield* fetchBytes(yield* attempt(() => resolve(pkg.url, index)), Package.LIMITS.archiveBytes)
        const verified = yield* Effect.tryPromise({
          try: () => Package.verifyPackage(bytes, { name: skill.name, version, digest: packageDigest, bytes: pkg.bytes }),
          catch: (error) => error,
        })
        const cert =
          pkg.record === undefined ? undefined : yield* fetchRecord(pkg.record, pkg.digest, index, skill.name)

        yield* fs.ensureDir(cache)
        yield* fs.makeDirectory(staging)
        for (const [name, data] of verified.files) yield* fs.writeWithDirs(path.join(staging, name), data)
        yield* fs.writeFileString(path.join(staging, ".redrob-version"), version)
        yield* fs.writeFileString(path.join(staging, ".redrob-digest"), packageDigest)
        if (cert !== undefined) yield* fs.writeFileString(path.join(staging, ".redrob-cert.json"), cert)
        // Install record (SPEC-P1-P5 v4, section 6.5): hashes of the installed bytes of the generated files,
        // so a hand-off run scope can tell when any of them changed after install (permission/run-scope.ts).
        // It goes to the engine's data folder, outside the package folder a local writer could edit.
        const record: Record<string, string> = {}
        for (const name of RunScope.INSTALL_ENTRIES) {
          const bytes = yield* fs.readFile(path.join(staging, name)).pipe(Effect.orElseSucceed(() => undefined))
          if (bytes !== undefined) record[name] = RunScope.sha256(bytes)
        }
        yield* fs.writeWithDirs(
          RunScope.recordPath(skill.name, packageDigest),
          JSON.stringify({ schema: 1, digest: packageDigest, files: record }),
        )
        yield* activate(fs, root, staging, true)
      }).pipe(
        Effect.catch((error) => Effect.logError("failed to install skill package", { skill: skill.name, error })),
        Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
      )
    })

    /** Returns the record text only when its digest names this archive; otherwise warns and returns undefined. */
    const fetchRecord = (ref: string, digest: string, index: string, skill: string) =>
      Effect.gen(function* () {
        const bytes = yield* fetchBytes(yield* attempt(() => resolve(ref, index)), 1024 * 1024)
        const text = yield* attempt(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes))
        const record = (yield* attempt(() => JSON.parse(text))) as { digest?: unknown } | null
        if (record?.digest === digest) return text
        yield* Effect.logWarning("certification record digest mismatch; skipping record", { skill })
        return undefined
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to fetch certification record", { skill, error }).pipe(Effect.as(undefined)),
        ),
      )

    const fetchIndex = Effect.fn("Discovery.fetchIndex")(function* (index: string) {
      yield* Effect.logInfo("fetching index", { url: index })
      return yield* HttpClientRequest.get(index).pipe(
        HttpClientRequest.acceptJson,
        http.execute,
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Index)),
        Effect.catch((err) =>
          Effect.logError("failed to fetch index", { url: index, error: err }).pipe(Effect.as(null)),
        ),
      )
    })

    const decodePackage = (skill: IndexSkill) =>
      skill.package === undefined
        ? Effect.succeed(undefined)
        : Schema.decodeUnknownEffect(IndexPackage)(skill.package).pipe(
            Effect.catch((error) =>
              Effect.logWarning("invalid skill package entry", { skill: skill.name, error }).pipe(
                Effect.as(undefined),
              ),
            ),
          )

    const installs = KeyedMutex.makeUnsafe<string>()

    const installOne = Effect.fn("Discovery.installOne")(function* (name: string, digest: string) {
      const wanted = bareDigest(digest)
      if (wanted === undefined) return yield* Effect.logWarning("skill install refused: malformed digest", { name })
      const base = CONSOLE_SKILLS_URL.endsWith("/") ? CONSOLE_SKILLS_URL : `${CONSOLE_SKILLS_URL}/`
      const index = new URL("index.json", base).href
      yield* installs.withLock(name)(
        Effect.gen(function* () {
          const data = yield* fetchIndex(index)
          const skill = data?.skills.find((item) => item.name === name)
          const pkg = skill === undefined ? undefined : yield* decodePackage(skill)
          if (skill === undefined || pkg === undefined || skill.version === undefined)
            return yield* Effect.logWarning("skill package not in the index", { name })
          if (bareDigest(pkg.digest) !== wanted)
            return yield* Effect.logWarning("skill package digest differs from the run's", { name })
          yield* pullPackage(skill, pkg, skill.version, path.join(cache, name), index)
        }),
      )
    })

    const pull = Effect.fn("Discovery.pull")(function* (url: string) {
      const base = url.endsWith("/") ? url : `${url}/`
      const index = new URL("index.json", base).href
      const host = base.slice(0, -1)

      const data = yield* fetchIndex(index)

      if (!data) return []

      const missing = data.skills.filter((skill) => !skill.files.includes("SKILL.md"))
      yield* Effect.forEach(
        missing,
        (skill) => Effect.logWarning("skill entry missing SKILL.md", { url: index, skill: skill.name }),
        { discard: true },
      )
      const list = data.skills.filter((skill) => skill.files.includes("SKILL.md"))

      const dirs = yield* Effect.forEach(
        list,
        (skill) =>
          Effect.gen(function* () {
            const root = path.join(cache, skill.name)
            const installed = () => fs.existsSafe(path.join(root, "SKILL.md"))
            const pkg = yield* decodePackage(skill)
            // A malformed package entry keeps an existing package install; per-file runs only when none exists.
            const keepPackage =
              skill.package !== undefined &&
              pkg === undefined &&
              (yield* fs.existsSafe(path.join(root, ".redrob-digest"))) &&
              (yield* installed())
            if (keepPackage) {
              // the current package install stays as it is
            } else if (pkg === undefined || skill.version === undefined) yield* pullFiles(skill, root, host)
            else {
              yield* pullPackage(skill, pkg, skill.version, root, index)
              const lkg = `${root}.lkg`
              if (!(yield* installed()) && (yield* fs.existsSafe(path.join(lkg, "SKILL.md")))) {
                yield* fs.remove(root, { recursive: true, force: true }).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("could not clear failed skill install before restore", { root, error }),
                  ),
                )
                yield* fs.rename(lkg, root).pipe(
                  Effect.catch((error) => Effect.logWarning("could not restore last-known-good", { root, error })),
                )
              }
              if (!(yield* installed())) yield* pullFiles(skill, root, host)
            }
            return (yield* installed()) ? root : null
          }),
        { concurrency: skillConcurrency },
      )

      return dirs.filter((dir): dir is string => dir !== null)
    })

    return Service.of({ pull, installOne })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: () => [FSUtil.node, path, httpClient] })

export * as Discovery from "./discovery"
