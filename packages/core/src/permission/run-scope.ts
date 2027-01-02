export * as RunScope from "./run-scope"

import path from "path"
import { createHash } from "crypto"
import { lstatSync, readFileSync, readdirSync, realpathSync } from "fs"
import { Global } from "../global"
import { MobileProfile } from "./mobile"

/**
 * The run scope of one hand-off session (SPEC-P1-P5 v4, section 6.5): what the single grant on the
 * Chat card allows. A `run_skill_script` call runs without asking only when its script is an entry
 * of the scope and the installed package still matches the scope byte for byte: the complete file
 * set under the package root equals `files` (the manifest files plus the install-time entries
 * `.redrob-package.json`, `.redrob-version` and `.redrob-cert.json`), every file is a regular file
 * with its recorded SHA-256, and no entry is a link, junction or reparse point. Anything else asks.
 * Process state like the folder grant (permission/mobile.ts); cleared with it.
 */

/** Generated package files the install records with hashes of their installed bytes. */
export const INSTALL_ENTRIES: readonly string[] = [".redrob-package.json", ".redrob-version", ".redrob-cert.json"]

/**
 * The install record the engine writes at install from the verified archive (skill/discovery.ts):
 * `{schema: 1, digest, files: {<install entry>: sha256}}`. It lives in the engine's own data folder, never
 * inside the package folder, so editing the package folder cannot also edit the hashes it is checked against.
 */
export const recordPath = (skill: string, digest: string) =>
  path.join(Global.Path.data, "skill-installs", skill, `${bare(digest)}.json`)
/** The installed archive digest (bare lower-case hex), written by the install; in the scope with its hash when set. */
export const DIGEST_FILE = ".redrob-digest"
const MANIFEST = ".redrob-package.json"

export type Scope = {
  readonly sessionId: string
  readonly skill: string
  readonly version: string
  /** Bare 64-hex archive digest the user approved. */
  readonly digest: string
  /** Canonical installed package root. */
  readonly root: string
  /** Entry points (package-relative, `/` separators) that run without asking. */
  readonly entries: ReadonlySet<string>
  /** Script calls this run admits without asking: the run's `limits.maxScriptRuns` from the claim. */
  readonly maxScriptRuns: number
  /** Package-relative path (NFC, `/`, case-folded on Windows) to SHA-256 hex. */
  readonly files: ReadonlyMap<string, string>
  /** Manifest `shell` (SPEC-WAVE-C C1): `none` drops bash from the session's tool list; absent = allowed. */
  readonly shell?: Shell
}

/** Package manifest `shell` values (SPEC-WAVE-C C1). */
export type Shell = "none" | "allowed"

/** Why a scoped run was refused; the call then asks as today. */
export type Mismatch =
  | { readonly reason: "no-scope" }
  | { readonly reason: "other-skill" }
  | { readonly reason: "install-script" }
  | { readonly reason: "not-entry"; readonly path: string }
  | { readonly reason: "missing"; readonly path: string }
  | { readonly reason: "extra"; readonly path: string }
  | { readonly reason: "hash"; readonly path: string }
  | { readonly reason: "type"; readonly path: string }

export type Check = { readonly ok: true } | { readonly ok: false; readonly mismatch: Mismatch }

/** A package-relative path as the scope compares it: NFC, `/` separators, lower-case on Windows. */
export function key(relative: string, platform: NodeJS.Platform = process.platform): string {
  const value = relative.normalize("NFC").replaceAll("\\", "/").replace(/^\.\//, "")
  return platform === "win32" ? value.toLowerCase() : value
}

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

const bare = (digest: string) => (digest.startsWith("sha256:") ? digest.slice(7) : digest).toLowerCase()

function read(file: string): Buffer | undefined {
  try {
    return lstatSync(file).isFile() ? readFileSync(file) : undefined
  } catch {
    return undefined
  }
}

/**
 * The install-time entries of a package root with the hashes in the engine's install record, plus the digest
 * file as it is now. Undefined when the record is missing, unreadable or names another archive.
 */
export function installFiles(skill: string, root: string, digest: string): Map<string, string> | undefined {
  if (!/^[0-9a-f]{64}$/.test(bare(digest))) return
  const raw = read(recordPath(skill, digest))
  const stamp = read(path.join(root, DIGEST_FILE))
  if (raw === undefined || stamp === undefined || bare(stamp.toString("utf8").trim()) !== bare(digest)) return
  try {
    const record = JSON.parse(raw.toString("utf8")) as { schema?: unknown; digest?: unknown; files?: unknown }
    if (record.schema !== 1 || typeof record.digest !== "string" || bare(record.digest) !== bare(digest)) return
    if (typeof record.files !== "object" || record.files === null) return
    const files = new Map<string, string>([[key(DIGEST_FILE), sha256(stamp)]])
    for (const [name, hash] of Object.entries(record.files as Record<string, unknown>)) {
      if (!INSTALL_ENTRIES.includes(name) || typeof hash !== "string") return
      files.set(key(name), hash.toLowerCase())
    }
    return files.has(key(MANIFEST)) ? files : undefined
  } catch {
    return
  }
}

/** A Console model id as `metadata.run_model` may name it (PROGRAM-v6 M1). */
export const RUN_MODEL = /^[a-z0-9][a-z0-9.-]{0,60}$/

/** The verified package manifest of an install, with the install-time entries it was checked against. */
export type Manifest = {
  readonly name: string
  readonly version: string
  readonly files: ReadonlyArray<{ readonly path: string; readonly sha256: string }>
  readonly shell?: Shell
  /** The packer's copy of `metadata.run_model`; absent when the skill sets none or the value is malformed. */
  readonly runModel?: string
  /** The install record's entries (hash by package-relative key), the manifest's own hash among them. */
  readonly install: ReadonlyMap<string, string>
}

/**
 * The manifest at `root` once the install record fits `digest` and the manifest's bytes hash as that record says.
 * Undefined when either check fails or the manifest is not one this engine understands (`shell` value, file rows).
 */
export function manifest(skill: string, root: string, digest: string): Manifest | undefined {
  const install = installFiles(skill, root, digest)
  const raw = read(path.join(root, MANIFEST))
  if (install === undefined || raw === undefined || sha256(raw) !== install.get(key(MANIFEST))) return
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as {
      name?: unknown
      version?: unknown
      files?: unknown
      shell?: unknown
      runModel?: unknown
    }
    if (typeof parsed.name !== "string" || typeof parsed.version !== "string" || !Array.isArray(parsed.files)) return
    // Another `shell` value is a manifest this engine does not understand: no scope, so every script asks.
    if (parsed.shell !== undefined && parsed.shell !== "none" && parsed.shell !== "allowed") return
    const files: Array<{ path: string; sha256: string }> = []
    for (const row of parsed.files as Array<{ path?: unknown; sha256?: unknown }>) {
      if (typeof row?.path !== "string" || typeof row.sha256 !== "string") return
      files.push({ path: row.path, sha256: bare(row.sha256) })
    }
    const runModel = typeof parsed.runModel === "string" && RUN_MODEL.test(parsed.runModel) ? parsed.runModel : undefined
    return {
      name: parsed.name,
      version: parsed.version,
      files,
      ...(parsed.shell ? { shell: parsed.shell } : {}),
      ...(runModel ? { runModel } : {}),
      install,
    }
  } catch {
    return
  }
}

/**
 * The scope for an installed package: the manifest files with their hashes, plus the install entries.
 * Undefined when the manifest or install record does not fit `digest`; `check` later refuses a non-canonical root.
 */
export function fromPackage(input: {
  readonly sessionId: string
  readonly skill: string
  readonly version: string
  readonly digest: string
  readonly root: string
  readonly entries: Iterable<string>
  readonly maxScriptRuns: number
}): Scope | undefined {
  const found = manifest(input.skill, input.root, input.digest)
  if (found === undefined || found.name !== input.skill || found.version !== input.version) return
  const files = new Map(found.install)
  for (const row of found.files) files.set(key(row.path), row.sha256)
  return {
    sessionId: input.sessionId,
    skill: input.skill,
    version: input.version,
    digest: bare(input.digest),
    root: input.root,
    entries: new Set([...input.entries].map((entry) => key(entry))),
    maxScriptRuns: input.maxScriptRuns,
    files,
    ...(found.shell ? { shell: found.shell } : {}),
  }
}

/**
 * Sets the session's scope (replacing an earlier one) and bumps its grant epoch. Paths are normalized and
 * the install-time entries are added from the install record when the scope lacks them.
 */
export function set(scope: Scope): void {
  const files = new Map([...scope.files].map(([name, hash]) => [key(name), hash.toLowerCase()] as const))
  for (const [name, hash] of installFiles(scope.skill, scope.root, scope.digest) ?? [])
    if (!files.has(name)) files.set(name, hash)
  MobileProfile.scopes().set(scope.sessionId, {
    ...scope,
    digest: bare(scope.digest),
    entries: new Set([...scope.entries].map((entry) => key(entry))),
    files,
  })
  MobileProfile.bumpEpoch(scope.sessionId)
}

/** The session's scope, if any. */
export function get(sessionId: string): Scope | undefined {
  return MobileProfile.scopes().get(sessionId)
}

type Walk = { readonly files: Map<string, string>; readonly dirs: Set<string> } | { readonly link: string }

/** Every regular file (key to absolute path) and folder under `root`; the first link or special entry stops it. */
function walk(root: string): Walk {
  const files = new Map<string, string>()
  const dirs = new Set<string>()
  const queue = [""]
  while (queue.length > 0) {
    const relative = queue.shift()!
    for (const name of readdirSync(path.join(root, relative))) {
      const child = relative === "" ? name : `${relative}/${name}`
      const info = lstatSync(path.join(root, child))
      // A junction reads as a symbolic link through lstat on Windows.
      if (info.isSymbolicLink()) return { link: child }
      if (info.isDirectory()) {
        dirs.add(key(child))
        queue.push(child)
      } else if (info.isFile()) files.set(key(child), path.join(root, child))
      else return { link: child }
    }
  }
  return { files, dirs }
}

/** Re-reads the installed package and checks one script against the scope, just before a spawn. */
export function check(sessionId: string, skill: string, script: string, install: boolean): Check {
  const refuse = (mismatch: Mismatch): Check => ({ ok: false, mismatch })
  const scope = get(sessionId)
  if (!scope) return refuse({ reason: "no-scope" })
  if (scope.skill !== skill) return refuse({ reason: "other-skill" })
  if (install) return refuse({ reason: "install-script" })
  const entry = key(script)
  if (!scope.entries.has(entry)) return refuse({ reason: "not-entry", path: entry })
  let found: Walk
  try {
    const info = lstatSync(scope.root)
    if (info.isSymbolicLink() || !info.isDirectory()) return refuse({ reason: "type", path: "" })
    if (key(realpathSync.native(scope.root)) !== key(scope.root)) return refuse({ reason: "type", path: "" })
    found = walk(scope.root)
  } catch {
    return refuse({ reason: "missing", path: "" })
  }
  if ("link" in found) return refuse({ reason: "type", path: key(found.link) })
  for (const name of scope.files.keys()) {
    if (found.dirs.has(name)) return refuse({ reason: "type", path: name })
    if (!found.files.has(name)) return refuse({ reason: "missing", path: name })
  }
  for (const name of found.files.keys()) if (!scope.files.has(name)) return refuse({ reason: "extra", path: name })
  for (const [name, hash] of scope.files) {
    const bytes = read(found.files.get(name)!)
    if (bytes === undefined) return refuse({ reason: "type", path: name })
    if (sha256(bytes) !== hash) return refuse({ reason: "hash", path: name })
  }
  return { ok: true }
}
