/**
 * Executor runs on this PC (SPEC-P1-P5 v4, section 6.3). The Chat API owns the run; the relay wakes
 * one connection with `desk.run` (a single-use nonce), and this machine claims the run (E5), makes a
 * run folder, imports the request's files (E6), runs the skill in a new session under the card's
 * one grant, beats every 30 s (E7), uploads the result files (E8) and finishes (E9). When the skill's
 * runner ends the run (`.run/state.json` at `finish` or `capped`) the files come from `.run/share.json`
 * and reply.md is the run text; otherwise the session's announced files and the model's last message.
 *
 * Built like `HiveRunner` (hive.ts), with its own journal `~/.redrob/desk/executor.json`: the entry
 * is written before the claim and the run secret before any other call. What is left there when the
 * engine starts again is interrupted (when a session was going) and then finished as failed, never
 * run a second time; a finish the server did not get is sent again each tick.
 */
import { createHash, randomBytes } from "node:crypto"
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Global } from "@redrob-code/core/global"
import { InstallationVersion } from "@redrob-code/core/installation/version"
import { MobileProfile } from "@redrob-code/core/permission/mobile"
import { RunScope } from "@redrob-code/core/permission/run-scope"
import { CONSOLE_MODEL_ID } from "@redrob-code/core/plugin/provider/redrob-constants"
import { SkillActivation } from "@redrob-code/core/skill/activation"
import { ChatError } from "./auth"
import type { DaemonApi } from "./daemon"
import {
  readCapped,
  readRunFile,
  runnerEnd,
  runnerState,
  same,
  sendEvents,
  serial,
  shareList,
  sniff,
  type Queue,
  type RunnerEnd,
} from "./run-events"
import {
  BEAT_INTERVAL_MS,
  BUILD_CAPPED_TEXT,
  EVENT_TAIL_MS,
  EXECUTOR_JOURNAL,
  IMPORT_EXTENSIONS,
  IMPORT_LIMITS,
  INTERRUPTED_TEXT,
  INTERRUPT_WAIT_MS,
  MAX_RESULT_FILES,
  PACKAGE_UNAVAILABLE,
  PACKAGE_UNAVAILABLE_TEXT,
  PREVIOUS_VERSION_RUNNING_TEXT,
  REPLY_MISSING_TEXT,
  RUN_CAPABILITY,
  SESSION_METADATA_KEY,
  STOPPED_ANSWERING_TEXT,
  type ClaimResult,
  type DeskRunPayload,
  type ExecutorAuth,
  type ExecutorChatApi,
  type ExecutorJournalEntry,
  type FinishRequest,
  type RunInput,
  type SessionRunMetadata,
  type UploadResult,
} from "./executor-contract"
import type { Attachment } from "./forward"
import { EVERY_MS, NO_ANSWER, READ_ONLY, outcome } from "./hive"
import type { Logger } from "./relay"
import { chooseRunModel, consoleModels, type ModelPrices } from "./run-model"
import { documentsDir, makeRunFolder, runRoot } from "./run-root"
import { deskHome, machine, type Machine } from "./settings"

/** The first leftover pass after the runner starts. */
const FIRST_MS = 5_000
/** How often a running session is looked at. */
const POLL_MS = 2_000
/** Inactive this many looks in a row with no finished answer (the turn never started): failed. */
const SETTLE_TRIES = 30
/** redrob-chat finish limits (spec E9). */
const TEXT_MAX = 400_000
const ERROR_MAX = 2_000
const OMITTED_MAX = 50
const OMITTED_NAME_MAX = 200
/** E8 sends per result file when an answer may have been lost or the version moved. */
const UPLOAD_TRIES = 3

export type ExecutorDaemon = Pick<DaemonApi, "raw">
export type Fetch = (url: string, init: RequestInit) => Promise<Response>

/** A verified package install (redrob skill/discovery.ts archive path). */
export type InstalledPackage = {
  /** Canonical package root. */
  readonly root: string
  /** Bare 64-hex archive digest from `.redrob-digest`. */
  readonly digest: string
  readonly version: string
}

export type ExecutorOptions = {
  readonly pollMs?: number
  readonly beatMs?: number
  /** How often the runner's stage journal is read; default `EVENT_TAIL_MS`. */
  readonly tailMs?: number
  readonly interruptWaitMs?: number
  /** The files a session announced (`Forwarder.attachmentsOf`). */
  readonly attachments?: (sessionId: string) => readonly Attachment[]
  /** The installed package of a skill; default reads the skill cache. */
  readonly installed?: (skill: string) => Promise<InstalledPackage | undefined>
  /** The folder holding run folders; default `run_root()`. */
  readonly runRoot?: () => Promise<string>
  readonly fetch?: Fetch
  /** The E6 preload; default `SkillActivation.preloadAt` in the session's folder. False keeps the ordinary skill load. */
  readonly preload?: (folder: string, sessionId: string, skill: string) => Promise<boolean>
  /** Writes a local line into the session as a synthetic message; default `SkillActivation.noteAt`. */
  readonly note?: (folder: string, sessionId: string, text: string) => Promise<boolean>
  /** Installs the card's package from the console library (`Discovery.installOne`); default over the app runtime. */
  readonly install?: (skill: string, digest: string) => Promise<void>
  /** The Console model listing the run model is checked against (M1); default the engine's catalog. */
  readonly models?: () => Promise<ModelPrices | undefined>
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

// -- journal ---------------------------------------------------------------------------------------

/** Runs this process is working on (module state: the relay and its runner are made again on sign-in). */
const active = new Set<string>()
/**
 * Skills with a run under way here, by name: the digest the runs hold and how many hold it. A wake for the same
 * skill with another digest is failed at once instead of swapping the install under the active run (H1 item 2).
 */
const activeSkills = new Map<string, { digest: string; count: number }>()

function holdSkill(skill: string, digest: string): void {
  const held = activeSkills.get(skill)
  if (held) held.count += 1
  else activeSkills.set(skill, { digest, count: 1 })
}

function releaseSkill(skill: string): void {
  const held = activeSkills.get(skill)
  if (!held) return
  held.count -= 1
  if (held.count === 0) activeSkills.delete(skill)
}

/** Default installer: the console library's archive for this digest, through the engine's Discovery service. */
async function installPackage(skill: string, digest: string): Promise<void> {
  const [{ AppRuntime }, { Discovery }] = await Promise.all([
    import("@/effect/app-runtime"),
    import("@/skill/discovery"),
  ])
  await AppRuntime.runPromise(Discovery.Service.use((discovery) => discovery.installOne(skill, digest)))
}

export function executorPath(): string {
  return path.join(deskHome(), ".redrob", "desk", EXECUTOR_JOURNAL)
}

/**
 * The journal's runs; no file is an empty journal. An unreadable or malformed file throws, so no run is
 * claimed and no entry is rewritten until the saved run keys can be read again.
 */
async function readEntries(): Promise<Record<string, ExecutorJournalEntry>> {
  const text = await readFile(executorPath(), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (text === undefined) return {}
  const value = JSON.parse(text) as { runs?: unknown } | null
  if (typeof value?.runs !== "object" || value.runs === null || Array.isArray(value.runs))
    throw new Error(`the run journal ${executorPath()} is not readable`)
  return value.runs as Record<string, ExecutorJournalEntry>
}

let writing: Promise<unknown> = Promise.resolve()

/** Serialized read-change-replace of the whole file (as hive.ts). */
function updateEntries(change: (runs: Record<string, ExecutorJournalEntry>) => void): Promise<void> {
  const run = writing.then(async () => {
    const runs = await readEntries()
    change(runs)
    const file = executorPath()
    await mkdir(path.dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    await writeFile(temp, JSON.stringify({ runs }, null, 2) + "\n", "utf8")
    await rename(temp, file)
  })
  writing = run.catch(() => undefined)
  return run
}

const setEntry = (id: string, entry: ExecutorJournalEntry) => updateEntries((runs) => void (runs[id] = entry))
const patchEntry = (id: string, patch: Partial<ExecutorJournalEntry>) =>
  updateEntries((runs) => {
    const entry = runs[id]
    if (entry) runs[id] = { ...entry, ...patch }
  })
const dropEntry = (id: string) => updateEntries((runs) => void delete runs[id])

/** The server will never take this call for the run (gone, stopped, another machine, key refused). */
const settled = (error: unknown) =>
  error instanceof ChatError && (error.status === 401 || error.status === 404 || error.status === 409)

// -- installed package -----------------------------------------------------------------------------

const bareHex = (value: unknown) => {
  const raw =
    typeof value === "string"
      ? value
          .trim()
          .replace(/^sha256:/, "")
          .toLowerCase()
      : ""
  return /^[0-9a-f]{64}$/.test(raw) ? raw : undefined
}

/** The verified install of `skill` in the skill cache, or undefined when there is none. */
export async function installedPackage(
  skill: string,
  cache = path.join(Global.Path.cache, "skills"),
): Promise<InstalledPackage | undefined> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(skill) || skill.includes("..")) return undefined
  const root = await realpath(path.join(cache, skill)).catch(() => undefined)
  if (!root) return undefined
  const text = (name: string) => readFile(path.join(root, name), "utf8").catch(() => undefined)
  const [digest, version] = await Promise.all([text(".redrob-digest"), text(".redrob-version")])
  const bare = bareHex(digest)
  if (!bare || !version?.trim()) return undefined
  // The manifest and install record are checked by RunScope.fromPackage when the scope is set.
  return { root, digest: bare, version: version.trim() }
}

// -- context import (spec 6.3 step 5) --------------------------------------------------------------

/** The import caps, widened from the contract constants so a test can lower them. */
export type ImportLimits = { readonly [K in keyof typeof IMPORT_LIMITS]: number }

export class ImportError extends Error {}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/** PURE. A safe file name for `assets/`; `taken` holds the lower-cased names already used. */
export function safeName(name: string, taken: Set<string>, max: number = IMPORT_LIMITS.maxNameLength): string {
  let clean = name
    .normalize("NFC")
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, "")
    .replace(/[. ]+$/, "")
    .trim()
  if (!clean || clean.startsWith(".")) clean = `file${clean}`
  const dot = clean.lastIndexOf(".")
  let stem = dot > 0 ? clean.slice(0, dot) : clean
  const ext = dot > 0 ? clean.slice(dot) : ""
  if (RESERVED.test(stem.split(".")[0] ?? "")) stem = `_${stem}`
  const fit = (s: string, suffix: string) => {
    const room = Math.max(1, max - [...ext].length - [...suffix].length)
    return [...s].slice(0, room).join("") + suffix + ext
  }
  let candidate = fit(stem, "")
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = fit(stem, ` (${n})`)
  taken.add(candidate.toLowerCase())
  return candidate
}

/** File signatures accepted for imported files. */
const MAGIC: Readonly<Record<string, string>> = {
  pdf: "pdf",
  docx: "zip",
  xlsx: "zip",
  pptx: "zip",
  hwpx: "zip",
  png: "png",
  jpg: "jpeg",
  jpeg: "jpeg",
  gif: "gif",
  webp: "webp",
}

/** A real folder that resolves to itself: not a link, junction or reparse point. */
async function isOwnFolder(dir: string): Promise<boolean> {
  const info = await lstat(dir).catch(() => undefined)
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return false
  const real = await realpath(dir).catch(() => undefined)
  return real !== undefined && same(path.resolve(real), path.resolve(dir))
}

/** Before each open and rename: the run folder and `assets` are still themselves and `target` is inside. */
async function checkFolders(folder: string, assets: string, target: string): Promise<void> {
  if (!(await isOwnFolder(folder)) || !(await isOwnFolder(assets))) throw new ImportError("the run folder changed")
  if (!same(path.dirname(assets), folder) || !same(path.dirname(target), assets))
    throw new ImportError("the run folder changed")
}

async function fileHash(file: string): Promise<string> {
  return sha256(await readFile(file))
}

/** One read of `reader`, or an abort after `idleMs` with nothing. */
function readWithin<T>(read: Promise<T>, idleMs: number, abort: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const idle = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort()
      reject(new ImportError("the download stalled"))
    }, idleMs)
  })
  return Promise.race([read, idle]).finally(() => clearTimeout(timer))
}

export type ImportResult = {
  readonly imported: string[]
  readonly failed: { readonly name: string; readonly reason: string }[]
}

/**
 * Streams each input into `assets/` with the caps of `IMPORT_LIMITS`: a temp file made exclusively,
 * aborted past 25 MB per file or 100 MB per run, sizes and magic bytes checked, the folders re-checked
 * before each open and rename, partial files removed. A retry that finds the same name with the same
 * size and SHA-256 keeps it.
 */
export async function importInputs(input: {
  readonly inputs: readonly RunInput[]
  readonly folder: string
  readonly assets: string
  readonly url: (attachmentId: string) => Promise<string>
  readonly fetch?: Fetch
  readonly limits?: ImportLimits
  /** Test seam: runs after a file is written and closed, before the rename-time check. */
  readonly beforeRename?: () => Promise<void>
}): Promise<ImportResult> {
  const limits = input.limits ?? IMPORT_LIMITS
  const fetchImpl = input.fetch ?? ((url, init) => fetch(url, init))
  const taken = new Set<string>()
  const result: ImportResult = { imported: [], failed: [] }
  let runBytes = 0
  for (const [index, item] of input.inputs.entries()) {
    const name = safeName(String(item.name ?? ""), taken, limits.maxNameLength)
    if (index >= limits.maxFiles) {
      result.failed.push({ name, reason: `more than ${limits.maxFiles} files` })
      continue
    }
    const temp = path.join(input.assets, `.${randomBytes(6).toString("hex")}.part`)
    try {
      const ext = (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "").toLowerCase()
      if (!IMPORT_EXTENSIONS.includes(ext)) throw new ImportError("this file type is not imported")
      if (!(item.size >= 0) || item.size > limits.maxFileBytes) throw new ImportError("over 25 MB")
      if (runBytes + item.size > limits.maxRunBytes) throw new ImportError("the run's files are over 100 MB")
      const got = await download(fetchImpl, await input.url(item.id), temp, input, item.size, limits, () => runBytes)
      runBytes += got.size
      const expected = MAGIC[ext]
      const kind = sniff(got.head)
      if (expected ? kind !== expected : kind !== undefined) throw new ImportError("the file is not what its name says")
      const target = path.join(input.assets, name)
      await input.beforeRename?.()
      await checkFolders(input.folder, input.assets, target)
      const existing = await lstat(target).catch(() => undefined)
      if (existing) {
        // A retry: the same name, size and SHA-256 is this file, imported before.
        if (!existing.isFile() || existing.size !== got.size || (await fileHash(target)) !== got.hash)
          throw new ImportError("a different file with this name is already there")
        await rm(temp, { force: true })
      } else await rename(temp, target)
      result.imported.push(name)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      result.failed.push({ name, reason: error instanceof ImportError ? error.message : "the download failed" })
    }
  }
  return result
}

async function download(
  fetchImpl: Fetch,
  url: string,
  temp: string,
  where: { readonly folder: string; readonly assets: string },
  declared: number,
  limits: ImportLimits,
  runSoFar: () => number,
): Promise<{ size: number; hash: string; head: Uint8Array }> {
  const controller = new AbortController()
  const connect = setTimeout(() => controller.abort(), limits.connectTimeoutMs)
  let response: Response
  try {
    response = await fetchImpl(url, { signal: controller.signal, redirect: "follow" })
  } catch {
    throw new ImportError(controller.signal.aborted ? "the download did not start" : "the download failed")
  } finally {
    clearTimeout(connect)
  }
  if (!response.ok || !response.body) throw new ImportError(`the download failed (${response.status})`)
  const length = response.headers.get("content-length")
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limits.maxFileBytes)) {
    controller.abort()
    throw new ImportError("over 25 MB")
  }
  await checkFolders(where.folder, where.assets, temp)
  const file = await open(temp, "wx")
  const hash = createHash("sha256")
  const head = new Uint8Array(16)
  let size = 0
  try {
    const reader = response.body.getReader()
    for (;;) {
      const { done, value } = await readWithin(reader.read(), limits.idleReadTimeoutMs, () => controller.abort())
      if (done) break
      if (size < head.length) head.set(value.subarray(0, head.length - size), size)
      size += value.byteLength
      // The header is optional and can lie: the body itself is capped.
      if (size > limits.maxFileBytes || size > declared) {
        controller.abort()
        throw new ImportError(size > limits.maxFileBytes ? "over 25 MB" : "bigger than it said")
      }
      if (runSoFar() + size > limits.maxRunBytes) {
        controller.abort()
        throw new ImportError("the run's files are over 100 MB")
      }
      hash.update(value)
      await file.write(value)
    }
  } finally {
    await file.close()
  }
  if (size !== declared) throw new ImportError("smaller than it said")
  return { size, hash: hash.digest("hex"), head: head.subarray(0, Math.min(size, head.length)) }
}

// -- runner ----------------------------------------------------------------------------------------

type Ending = "cancelled" | "machine" | "unauthorized"

type Running = {
  auth: ExecutorAuth
  seq: number
  sessionId?: string
  /** The session's folder (its location). */
  folder?: string
  folderName?: string
  ending?: Ending
  /** The beat in flight, if any. */
  beating?: Promise<void>
  timer?: ReturnType<typeof setInterval>
  /** Every Chat call of the run (E7, E8, E10, E9), one at a time. */
  queue: Queue
  /** Stage events still flow; a refused event turns them off for the run. */
  events: boolean
  /** The last stage event E10 took. */
  sent: number
  tailTimer?: ReturnType<typeof setInterval>
  /** The journal pass in flight, if any. */
  tailing?: Promise<void>
  /** The finish is under way: no more stage events. */
  closed?: boolean
}

type Result = Omit<FinishRequest, "completionVersion">

/** How the session ended; `runner` when the runner's state ended it, so its files come from share.json. */
type Followed = { status: "done" | "failed"; text?: string; error?: string; runner?: true }

/** A runner-listed or model-announced result, or a runner manifest that could not be read. */
type ResultFile =
  | { readonly name: string; readonly path: string; readonly id: string; readonly folder?: string }
  | { readonly name: string; readonly reason: string }

/**
 * PURE. The run's outcome from the runner's end: `finish` is done with reply.md as the text (failed without
 * one); `capped` is failed with its report as the text and the error (PROGRAM-v5 v3 item 6, v4 item 2).
 */
export function ended(end: RunnerEnd): Followed {
  if (end.stage === "finish")
    return end.text
      ? { status: "done", text: end.text, runner: true }
      : { status: "failed", error: REPLY_MISSING_TEXT, runner: true }
  return {
    status: "failed",
    error: end.text ?? BUILD_CAPPED_TEXT,
    ...(end.text ? { text: end.text } : {}),
    runner: true,
  }
}

const finalStatus = (status: string) => ["completed", "failed", "cancelled", "expired"].includes(status)

export class ExecutorRunner {
  private timers: ReturnType<typeof setTimeout>[] = []
  private ticking = false
  /** Runs started by this runner, for tests and shutdown. */
  readonly running = new Set<Promise<void>>()
  private readonly pollMs: number
  private readonly beatMs: number
  private readonly tailMs: number
  private readonly interruptWaitMs: number
  private readonly installed: (skill: string) => Promise<InstalledPackage | undefined>

  constructor(
    private readonly chat: ExecutorChatApi,
    private readonly daemon: ExecutorDaemon,
    private readonly log: Logger,
    private readonly options: ExecutorOptions = {},
  ) {
    this.pollMs = options.pollMs ?? POLL_MS
    this.beatMs = options.beatMs ?? BEAT_INTERVAL_MS
    this.tailMs = options.tailMs ?? EVENT_TAIL_MS
    this.interruptWaitMs = options.interruptWaitMs ?? INTERRUPT_WAIT_MS
    this.installed = options.installed ?? ((skill) => installedPackage(skill))
  }

  start(): void {
    if (this.timers.length) return
    this.timers.push(
      setTimeout(() => void this.tick(), FIRST_MS),
      setInterval(() => void this.tick(), EVERY_MS),
    )
    for (const timer of this.timers) timer.unref?.()
  }

  /** No new leftover passes. A run already going finishes and reports. */
  stop(): void {
    for (const timer of this.timers) clearTimeout(timer)
    this.timers = []
  }

  /** One pass over the journal: recover leftovers and resend finishes the server did not take. */
  async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      const self = await machine()
      for (const [id, entry] of Object.entries(await readEntries())) {
        if (active.has(id)) continue
        await this.recover(id, entry, self.id).catch((error) =>
          this.log.warn(`executor: run ${id} recovery failed, will retry: ${message(error)}`),
        )
      }
    } catch (error) {
      this.log.warn(`executor: ${message(error)}`)
    } finally {
      this.ticking = false
    }
  }

  /**
   * A run this process did not start (the engine restarted mid-run). A live session is interrupted
   * and confirmed stopped before the run is failed; until then the entry stays and is tried again.
   */
  private async recover(id: string, entry: ExecutorJournalEntry, machineId: string): Promise<void> {
    // No key: no call can reach the run. The lease lapses and the sweep (U9) fails it.
    if (!entry.secret) return dropEntry(id)
    const auth: ExecutorAuth = {
      runId: id,
      secret: entry.secret,
      machineId,
      version: entry.version,
      packageDigest: entry.digest,
    }
    if (entry.finish) return void (await this.report(auth, entry.finish))
    if (entry.sessionId && !entry.interrupted) {
      if (!(await this.interrupt(entry.sessionId))) {
        this.log.warn(`executor: run ${id} session ${entry.sessionId} did not stop yet`)
        return
      }
      await patchEntry(id, { interrupted: true })
    }
    await this.report(auth, {
      completionVersion: 1,
      status: "failed",
      text: INTERRUPTED_TEXT,
      error: INTERRUPTED_TEXT,
    })
  }

  /** A `desk.run` wake (relay sender only, checked by the caller): claim the run and start it. */
  async wake(wake: DeskRunPayload): Promise<void> {
    const id = wake.runId
    // Reserved before the first await, so a second wake for the same run cannot reach the claim too.
    if (active.has(id)) return
    active.add(id)
    let started = false
    try {
      started = await this.claimAndRun(wake)
    } finally {
      if (!started) active.delete(id)
    }
  }

  /** The wake after its run id is reserved; true when the run started (it then releases the id itself). */
  private async claimAndRun(wake: DeskRunPayload): Promise<boolean> {
    const id = wake.runId
    if ((await readEntries())[id]) return false
    // Another digest of this skill is running here: the wake is claimed and failed, nothing is installed or swapped.
    const busy = activeSkills.get(wake.skill)?.digest
    if (busy !== undefined && busy !== wake.digest) {
      this.log.warn(`executor: ${wake.skill} ${busy.slice(0, 12)} is still running here; ${id} is refused`)
      await this.claimAndFail(wake, PREVIOUS_VERSION_RUNNING_TEXT)
      return false
    }
    // Held from here so a second wake with another digest cannot swap the install before this run's claim.
    holdSkill(wake.skill, wake.digest)
    let started = false
    try {
      started = await this.installAndRun(wake)
      return started
    } finally {
      if (!started) releaseSkill(wake.skill)
    }
  }

  /** The wake while its skill is held: install the card's package when missing, claim, then run. */
  private async installAndRun(wake: DeskRunPayload): Promise<boolean> {
    const id = wake.runId
    let installed = await this.installed(wake.skill)
    if (installed?.digest !== wake.digest) {
      // One install of the card's archive (H1: only that digest, verified; nothing newer), then look again.
      await (this.options.install ?? installPackage)(wake.skill, wake.digest).catch((error) =>
        this.log.warn(`executor: skill install failed: ${message(error)}`),
      )
      installed = await this.installed(wake.skill)
    }
    // Still not here after the install (the digest left the index, or the download failed): the run is
    // claimed and failed as `package_unavailable`, so Chat shows it instead of a silent no-show (PROGRAM-v5 C3).
    if (installed?.digest !== wake.digest) {
      this.log.warn(`executor: ${wake.skill} ${wake.digest.slice(0, 12)} is not installed here`)
      await this.claimAndFail(wake, PACKAGE_UNAVAILABLE_TEXT)
      this.log.info(`executor: run ${id} failed (${PACKAGE_UNAVAILABLE})`)
      return false
    }
    const claimed = await this.claim(wake)
    if (!claimed) return false
    this.log.info(`executor: running ${id}`)
    const going = this.run(claimed.claim, claimed.auth, claimed.self)
      .catch((error) => this.log.warn(`executor: run ${id} could not be recorded: ${message(error)}`))
      .finally(() => {
        active.delete(id)
        releaseSkill(wake.skill)
        this.running.delete(going)
      })
    this.running.add(going)
    return true
  }

  /** Claims the run and journals its key; undefined when the server would not give it to this machine. */
  private async claim(wake: DeskRunPayload): Promise<{ claim: ClaimResult; auth: ExecutorAuth; self: Machine } | undefined> {
    const id = wake.runId
    const self = await machine()
    let claim: ClaimResult
    try {
      await setEntry(id, { at: Date.now(), version: 0, digest: wake.digest })
      claim = await this.chat.executorClaim(id, {
        nonce: wake.nonce,
        machineId: self.id,
        packageDigest: wake.digest,
        engineVersion: InstallationVersion.slice(0, 40),
        caps: [RUN_CAPABILITY],
      })
      if (!claim.executorSecret) throw new ChatError(409, "claim answered without a run key")
      // The key first: every later call needs it, and a restart must be able to finish the run.
      await setEntry(id, {
        at: Date.now(),
        version: claim.version,
        digest: claim.packageDigest,
        secret: claim.executorSecret,
      })
    } catch (error) {
      if (settled(error)) await dropEntry(id).catch(() => undefined)
      this.log.warn(`executor: claim of ${id} failed: ${message(error)}`)
      return undefined
    }
    const auth: ExecutorAuth = {
      runId: id,
      secret: claim.executorSecret,
      machineId: self.id,
      version: claim.version,
      packageDigest: claim.packageDigest,
    }
    return { claim, auth, self }
  }

  /** Claims the run only to finish it as failed with `error`, so Chat shows why instead of a silent no-show. */
  private async claimAndFail(wake: DeskRunPayload, error: string): Promise<void> {
    const claimed = await this.claim(wake)
    if (!claimed) return
    await this.report(claimed.auth, { completionVersion: 1, status: "failed", error }).catch((cause) =>
      this.log.warn(`executor: run ${wake.runId} could not be recorded: ${message(cause)}`),
    )
  }

  private async run(claim: ClaimResult, auth: ExecutorAuth, self: Machine): Promise<void> {
    const state: Running = { auth, seq: 0, queue: serial(), events: true, sent: 0 }
    let result: Result | undefined
    try {
      result = self.access === "read_only" ? { status: "failed", error: READ_ONLY } : await this.execute(claim, state)
    } catch (error) {
      if (state.ending) result = await this.stopped(state)
      else if (state.sessionId && !(await this.interrupt(state.sessionId).catch(() => false))) {
        // The session may still be running with the user's rights: the entry stays and recovery
        // interrupts and confirms before the run is failed.
        this.log.warn(`executor: run ${claim.id} failed and its session did not stop yet: ${message(error)}`)
        return
      } else result = { status: "failed", error: message(error) }
    } finally {
      if (state.timer) clearInterval(state.timer)
      if (state.tailTimer) clearInterval(state.tailTimer)
      await state.tailing
      state.closed = true
    }
    if (!result) {
      await dropEntry(claim.id)
      this.log.info(`executor: run ${claim.id} stopped (${state.ending})`)
      return
    }
    const finish = { completionVersion: 1, ...result }
    await state.queue(() => this.report(state.auth, finish))
    this.log.info(`executor: run ${claim.id} ${result.status}`)
  }

  private async execute(claim: ClaimResult, state: Running): Promise<Result | undefined> {
    const root = await (this.options.runRoot ?? (async () => runRoot(await documentsDir())))()
    const { folder, assets } = await makeRunFolder(claim.id, root)
    state.folderName = path.basename(folder)
    const inputs = await importInputs({
      inputs: claim.attachments,
      folder,
      assets,
      url: async (attachmentId) => (await this.chat.executorInputUrl(state.auth, attachmentId)).url,
      fetch: this.options.fetch,
    })

    const metadata: SessionRunMetadata = { runId: claim.id, skill: claim.skill.name }
    const model = await this.runModel(claim)
    // The v1 create takes metadata and a model (session/session.ts CreateInput); the v2 one takes only a location.
    const created = await this.daemon.raw("POST", `/session?directory=${encodeURIComponent(folder)}`, {
      metadata: { [SESSION_METADATA_KEY]: metadata },
      model: { providerID: "redrob", id: model },
    })
    const body = created.body as { id?: unknown; data?: { id?: unknown } } | undefined
    const sessionId = typeof body?.id === "string" ? body.id : body?.data?.id
    if (created.status >= 300 || typeof sessionId !== "string")
      throw new Error(`could not start a session on this computer (${created.status})`)
    state.sessionId = sessionId
    state.folder = folder
    await patchEntry(claim.id, { sessionId })
    // Nobody is at the screen: edits inside the run folder run; the card's grant covers the package.
    MobileProfile.mark(sessionId, "edits")
    if (!MobileProfile.grant(sessionId, folder)) this.log.warn(`executor: could not grant ${folder}`)
    if (claim.grantAccepted) await this.scope(sessionId, claim)

    await this.beat(state)
    if (state.ending) return this.stopped(state)
    state.timer = setInterval(() => void this.beat(state), this.beatMs)
    state.timer.unref?.()
    state.tailTimer = setInterval(() => void this.tail(state), this.tailMs)
    state.tailTimer.unref?.()

    // False (an ask, a deny, no such skill): the model loads the skill itself, as today.
    const loaded = await (this.options.preload ?? ((...args) => this.preload(...args)))(
      folder,
      sessionId,
      claim.skill.name,
    ).catch((error) => {
      this.log.warn(`executor: preload of ${claim.skill.name} failed: ${message(error)}`)
      return false
    })
    const sent = await this.daemon.raw("POST", `/api/session/${sessionId}/prompt`, {
      prompt: { text: prompt(claim, folder, inputs, loaded) },
    })
    if (sent.status >= 300) throw new Error(`could not send the prompt (${sent.status})`)

    const out = await this.follow(state)
    if (state.ending || !out) return this.stopped(state)
    clearInterval(state.timer)
    state.timer = undefined
    clearInterval(state.tailTimer)
    state.tailTimer = undefined
    // The lines the runner wrote last (the review at finish) go out before the results.
    await state.tailing
    await this.tail(state)
    if (state.ending) return this.stopped(state)
    await this.beat(state, "finishing")
    if (state.ending) return this.stopped(state)
    // The runner's end lists its own files; a model-ended session shares what the model announced.
    const files = out.runner ? await this.shared(folder) : this.announced(state.sessionId!)
    const uploads = await this.upload(state, files, claim.limits.maxFileBytes)
    if (state.ending) return this.stopped(state)
    return {
      status: out.status,
      ...(out.text ? { text: out.text.slice(0, TEXT_MAX) } : {}),
      ...(out.error ? { error: out.error.slice(0, ERROR_MAX) } : {}),
      ...uploads,
    }
  }

  /** The files the session announced (`share_file`), as upload candidates. */
  private announced(sessionId: string): ResultFile[] {
    return (this.options.attachments?.(sessionId) ?? []).map((item) => ({
      name: item.name,
      path: item.path,
      id: item.id,
    }))
  }

  /**
   * The files `.run/share.json` lists. Each is read at upload by `readRunFile`: a regular file inside the run
   * folder (no link or junction), through the handle of the file it checked; a refused entry is uploaded as
   * nothing and listed as omitted (PROGRAM-v5 C2).
   */
  private async shared(folder: string): Promise<ResultFile[]> {
    const listed = await shareList(folder)
    if (!listed) return [{ name: "share.json", reason: "unreadable" }]
    return listed.map((relative, index) => ({
      name: path.basename(relative.replaceAll("\\", "/")),
      path: relative,
      id: `share:${index + 1}`,
      folder,
    }))
  }

  /**
   * M1: the model priced for this run. An accepted manifest model is used only when the grant, installed package,
   * manifest identity, and Console prices all match; every other path explicitly selects the priced default.
   */
  private async runModel(claim: ClaimResult): Promise<string> {
    if (!claim.grantAccepted) return CONSOLE_MODEL_ID
    const pkg = await this.installed(claim.skill.name)
    if (!pkg || pkg.digest !== claim.packageDigest) return CONSOLE_MODEL_ID
    const manifest = RunScope.manifest(claim.skill.name, pkg.root, pkg.digest)
    if (!manifest?.runModel || manifest.name !== claim.skill.name || manifest.version !== claim.skill.version)
      return CONSOLE_MODEL_ID
    const listing = await (this.options.models ?? consoleModels)().catch((error) => {
      this.log.warn(`executor: model listing unavailable: ${message(error)}`)
      return undefined
    })
    const chosen = chooseRunModel(manifest.runModel, listing)
    if (chosen !== manifest.runModel)
      this.log.warn(`executor: run model ${manifest.runModel} of ${claim.skill.name} not accepted; default used`)
    return chosen
  }

  /** The card's grant as the session's run scope, only when the installed package is the approved one. */
  private async scope(sessionId: string, claim: ClaimResult): Promise<void> {
    const pkg = await this.installed(claim.skill.name)
    if (!pkg || pkg.digest !== claim.packageDigest || !claim.skill.entry) {
      this.log.warn(`executor: ${claim.skill.name} here is not the approved package; its scripts will ask`)
      return
    }
    try {
      // fromPackage checks the manifest and install record against the digest; undefined: no scope.
      const scope = RunScope.fromPackage({
        sessionId,
        skill: claim.skill.name,
        version: pkg.version,
        digest: pkg.digest,
        root: pkg.root,
        entries: [claim.skill.entry],
        maxScriptRuns: claim.limits.maxScriptRuns,
      })
      if (scope) RunScope.set(scope)
      else this.log.warn(`executor: ${claim.skill.name} install record does not match; its scripts will ask`)
    } catch (error) {
      // Without a scope every package script asks, as today.
      this.log.warn(`executor: run scope not set: ${message(error)}`)
    }
  }

  /** E6: builds the session's location (any session route does), then preloads the skill there. */
  private async preload(folder: string, sessionId: string, skill: string): Promise<boolean> {
    await this.daemon.raw("GET", `/api/session/${sessionId}`)
    return SkillActivation.preloadAt(folder, { sessionID: sessionId, name: skill })
  }

  /** The 401 line as a synthetic message; the location is built first, as for the preload. */
  private async note(folder: string, sessionId: string, text: string): Promise<boolean> {
    await this.daemon.raw("GET", `/api/session/${sessionId}`)
    return SkillActivation.noteAt(folder, { sessionID: sessionId, text })
  }

  /**
   * Follows the turn to its end, or until a beat asks the run to stop (undefined then). Once the session is
   * idle, the runner's own end (`.run/state.json` at `finish` or `capped`) wins over the model's last message:
   * reply.md is the run text and `share.json` names the files (PROGRAM-v5 C2, v3 item 5).
   */
  private async follow(state: Running): Promise<Followed | undefined> {
    const sessionId = state.sessionId!
    let idle = 0
    let stopping = false
    while (idle < SETTLE_TRIES) {
      await Bun.sleep(this.pollMs)
      if (state.ending) return undefined
      // E3: the runner's terminal files (`finish`/`capped` state, a non-empty reply.md, a readable share.json)
      // end the run before the model's next request; the session is interrupted once and the end taken when
      // the interrupt confirms. An unconfirmed interrupt or any parse failure keeps today's path below.
      if (!stopping && state.folder) {
        const end = await runnerEnd(state.folder, TEXT_MAX).catch(() => undefined)
        if (end?.text && (await shareList(state.folder)) !== undefined) {
          stopping = true
          const confirmed = await this.interrupt(sessionId).catch(() => false)
          if (state.ending) return undefined
          if (confirmed) return ended(end)
        }
      }
      const now = await this.daemon.raw("GET", "/api/session/active")
      if ((now.body as { data?: Record<string, unknown> } | undefined)?.data?.[sessionId] !== undefined) {
        idle = 0
        continue
      }
      const end = state.folder ? await runnerEnd(state.folder, TEXT_MAX).catch(() => undefined) : undefined
      if (end) return ended(end)
      const context = await this.daemon.raw("GET", `/api/session/${sessionId}/context`)
      const out = outcome((context.body as { data?: unknown } | undefined)?.data)
      if (out) return out
      idle += 1
    }
    return { status: "failed", error: NO_ANSWER }
  }

  /** E7. Applies what the answer says: cancel, moved version, another machine, refused key. */
  private async beat(state: Running, stage = "working"): Promise<void> {
    // A timer beat still in flight is skipped over; the `finishing` beat waits for it instead.
    if (state.beating && stage === "finishing") await state.beating
    if (state.beating || state.ending) return
    const done = this.send(state, stage)
    state.beating = done
    await done
  }

  private async send(state: Running, stage: string): Promise<void> {
    try {
      // The runner's own stage while it works; `finishing` stays the engine's. Its counts either way.
      const runner = state.folder ? await runnerState(state.folder) : {}
      const beat = await this.call(state, (auth) =>
        this.chat.executorProgress(auth, {
          seq: ++state.seq,
          stage: stage === "working" ? (runner.stage ?? stage) : stage,
          ...(runner.counts ? { counts: runner.counts } : {}),
          ...(state.sessionId ? { sessionId: state.sessionId } : {}),
          ...(state.folderName ? { folderName: state.folderName } : {}),
        }),
      )
      if (beat.cancelRequested || finalStatus(beat.status)) state.ending = "cancelled"
    } catch (error) {
      this.conflict(state, error)
    } finally {
      state.beating = undefined
    }
  }

  /** One run call behind the run's others, with the auth current when it starts; keeps the answered version. */
  private call<T extends { readonly version: number }>(state: Running, job: (auth: ExecutorAuth) => Promise<T>) {
    return state.queue(async () => {
      const out = await job(state.auth)
      state.auth = { ...state.auth, version: out.version }
      return out
    })
  }

  /** One pass over the runner's stage journal (a pass in flight is joined, not doubled). */
  private tail(state: Running): Promise<void> {
    state.tailing ??= this.sendEvents(state).finally(() => (state.tailing = undefined))
    return state.tailing
  }

  private async sendEvents(state: Running): Promise<void> {
    if (!state.folder || !state.events || state.ending || state.closed) return
    try {
      await sendEvents({
        folder: state.folder,
        sent: state.sent,
        call: (job) => this.call(state, job),
        upload: (auth, file) => this.chat.executorUpload(auth, file),
        event: (auth, body) => this.chat.executorEvent(auth, body),
        save: async (sent) => {
          state.sent = sent
        },
        stopped: () => state.ending !== undefined || state.closed === true,
        warn: (line) => this.log.warn(line),
      })
    } catch (error) {
      // A refused event (400) or non-gap 422 would be refused on every pass: stop events, with the cursor kept.
      if (
        error instanceof ChatError &&
        (error.status === 400 || (error.status === 422 && error.expectedSeq === undefined))
      ) {
        state.events = false
        this.log.warn(`executor: run ${state.auth.runId} stage events stopped (${message(error)})`)
      } else this.conflict(state, error)
    }
  }

  /** How an executor-route failure ends the run; other errors (offline) leave it going. */
  private conflict(state: Running, error: unknown): void {
    if (!(error instanceof ChatError)) return void this.log.warn(`executor: beat failed: ${message(error)}`)
    if (error.status === 401) state.ending = "unauthorized"
    else if (error.status === 404) state.ending = "machine"
    else if (error.status === 409 && error.conflict?.code === "moved" && typeof error.conflict.version === "number") {
      state.auth = { ...state.auth, version: error.conflict.version }
      if (error.conflict.cancelRequested || (error.conflict.status && finalStatus(error.conflict.status)))
        state.ending = "cancelled"
    } else if (error.status === 409 && error.conflict?.code === "machine") state.ending = "machine"
    else if (error.status === 409) state.ending = "cancelled"
    else this.log.warn(`executor: beat failed: ${message(error)}`)
  }

  /** The run was told to stop: interrupt the session, then cancel (a finish) or just stop (none). */
  private async stopped(state: Running): Promise<Result | undefined> {
    if (state.timer) clearInterval(state.timer)
    state.timer = undefined
    if (state.tailTimer) clearInterval(state.tailTimer)
    state.tailTimer = undefined
    if (state.sessionId) await this.interrupt(state.sessionId).catch(() => false)
    if (state.ending === "cancelled") return { status: "cancelled" }
    if (state.ending === "unauthorized") {
      // The Chat API refused the key, so nothing reaches Chat; the line goes into the PC session and the sweep (U9) closes the Chat message.
      const note = this.options.note ?? ((...args) => this.note(...args))
      const written =
        state.sessionId && state.folder
          ? await note(state.folder, state.sessionId, STOPPED_ANSWERING_TEXT).catch(() => false)
          : false
      if (!written) this.log.warn(`executor: ${STOPPED_ANSWERING_TEXT}`)
    }
    return undefined
  }

  /**
   * E8 for the run's result files: at most 12, each once; the rest are listed as omitted. A file over
   * the run's `maxFileBytes` is omitted before it is read. An answer that may have been lost (offline, 5xx)
   * or a `moved` version is sent again with the same `engineAttachmentId`, which E8 answers idempotently.
   */
  private async upload(
    state: Running,
    candidates: readonly ResultFile[],
    maxFileBytes: number,
  ): Promise<Pick<FinishRequest, "files" | "omitted">> {
    const files: string[] = []
    const omitted: { name: string; reason: string }[] = []
    const omit = (name: string, reason: string) =>
      omitted.push({ name: [...name].slice(0, OMITTED_NAME_MAX).join(""), reason })
    for (const [index, attachment] of candidates.entries()) {
      if (state.ending) break
      if ("reason" in attachment) {
        omit(attachment.name, attachment.reason)
        continue
      }
      if (index >= MAX_RESULT_FILES) {
        omit(attachment.name, `over the ${MAX_RESULT_FILES}-file limit`)
        continue
      }
      try {
        const bytes = attachment.folder
          ? await readRunFile(attachment.folder, attachment.path, maxFileBytes)
          : await readCapped(attachment.path, maxFileBytes)
        if (!(bytes instanceof Uint8Array)) {
          omit(attachment.name, bytes?.kind === "refused" ? bytes.refused : "too large for this run")
          continue
        }
        let uploaded: UploadResult
        for (let attempt = 1; ; attempt++) {
          try {
            uploaded = await this.call(state, (auth) =>
              this.chat.executorUpload(auth, { name: attachment.name, bytes, engineAttachmentId: attachment.id }),
            )
            break
          } catch (error) {
            const moved = error instanceof ChatError && error.status === 409 && error.conflict?.code === "moved"
            const lost = !(error instanceof ChatError) || error.status >= 500 || error.status === 429
            if (!(moved || lost) || attempt >= UPLOAD_TRIES || state.ending) throw error
            if (moved) this.conflict(state, error)
            else await Bun.sleep(this.pollMs * attempt)
            // A moved answer can carry the user's cancel: send nothing more for a cancelled run.
            if (state.ending) throw error
          }
        }
        state.auth = { ...state.auth, version: uploaded.version }
        files.push(uploaded.attachmentId)
      } catch (error) {
        if (error instanceof ChatError && error.status === 409) {
          this.conflict(state, error)
          if (!state.ending) {
            omit(attachment.name, "the run moved on; try again")
            continue
          }
          break
        }
        if (error instanceof ChatError && error.status === 401) {
          state.ending = "unauthorized"
          break
        }
        const reason =
          error instanceof ChatError && error.status === 413
            ? "too large for this run"
            : error instanceof ChatError && error.status === 400
              ? "looks like it holds a secret"
              : "the upload failed"
        omit(attachment.name, reason)
      }
    }
    return {
      ...(files.length ? { files } : {}),
      ...(omitted.length ? { omitted: omitted.slice(0, OMITTED_MAX) } : {}),
    }
  }

  /** E9, kept in the journal until acknowledged. A `moved` answer is retried once with its version. */
  private async report(auth: ExecutorAuth, finish: FinishRequest): Promise<boolean> {
    let current = auth
    for (let attempt = 0; ; attempt++) {
      try {
        await this.chat.executorFinish(current, finish)
        break
      } catch (error) {
        const moved =
          error instanceof ChatError && error.conflict?.code === "moved" ? error.conflict.version : undefined
        if (attempt === 0 && typeof moved === "number") {
          current = { ...current, version: moved }
          continue
        }
        if (settled(error)) break
        if (error instanceof ChatError && error.status === 400) {
          this.log.warn(`executor: finishing run ${auth.runId} was refused: ${message(error)}`)
          break
        }
        await patchEntry(auth.runId, { version: current.version, finish })
        this.log.warn(`executor: finishing run ${auth.runId} failed, will retry: ${message(error)}`)
        return false
      }
    }
    await dropEntry(auth.runId)
    return true
  }

  /** Interrupts a session and waits (at most `interruptWaitMs`) until it is no longer active. */
  private async interrupt(sessionId: string): Promise<boolean> {
    const sent = await this.daemon.raw("POST", `/api/session/${sessionId}/interrupt`).catch(() => undefined)
    if (!sent) return false
    if (sent.status === 404) return true
    if (sent.status >= 300) return false
    const until = Date.now() + this.interruptWaitMs
    for (;;) {
      const now = await this.daemon.raw("GET", "/api/session/active").catch(() => undefined)
      const data = (now?.body as { data?: Record<string, unknown> } | undefined)?.data
      if (now && now.status < 300 && data?.[sessionId] === undefined) return true
      if (Date.now() >= until) return false
      await Bun.sleep(Math.min(this.pollMs, 1_000))
    }
  }
}

/** PURE. The run's prompt, from structured fields only; `loaded` when the preload put the skill in the session. */
export function prompt(claim: ClaimResult, folder: string, inputs: ImportResult, loaded = false): string {
  const names = inputs.imported.length ? inputs.imported.join(", ") : "none"
  const failed = inputs.failed.map((f) => `\nnot imported: ${f.name} (${f.reason})`).join("")
  const skill = loaded
    ? `Skill ${claim.skill.name} (${claim.skill.entry ?? "SKILL.md"}) is already loaded in this session; do not load it again. Run it for the request below.\n`
    : `Run skill ${claim.skill.name} (${claim.skill.entry ?? "SKILL.md"}) for the request below.\n`
  return (
    skill +
    `Run folder: ${folder}\nInputs in assets/: ${names}${failed}\n` +
    `Reply in the language of the request.\n\nRequest:\n${claim.requestText}`
  )
}
