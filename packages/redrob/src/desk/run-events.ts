/**
 * Serial stage events of a PC run (SPEC-WAVE-C C3 item 2). The skill's runner writes `.run/state.json` and
 * `.run/events.jsonl` in the run folder; the engine sends the state with each beat (E7) and every journal
 * line past the last one sent: a page image first as a preview file (E8 `purpose=preview`), then the event
 * (E10). Every call of a run goes through one queue, so no two are in flight at once.
 */
import { createHash } from "node:crypto"
import { lstat, open, realpath } from "node:fs/promises"
import path from "node:path"
import { ChatError } from "./auth"
import {
  PREVIEW_LIMITS,
  RUNNER_EVENTS_FILE,
  RUNNER_REPLY_FILE,
  RUNNER_SHARE_FILE,
  RUNNER_STATE_FILE,
  type EventKind,
  type EventRequest,
  type EventResult,
  type ExecutorAuth,
  type PreviewNoteCode,
  type UploadFile,
  type UploadResult,
} from "./executor-contract"

/** Runs `job` after every job queued before it, settled or not. */
export type Queue = <T>(job: () => Promise<T>) => Promise<T>

export function serial(): Queue {
  let last: Promise<unknown> = Promise.resolve()
  return (job) => {
    const run = last.then(job)
    last = run.catch(() => undefined)
    return run
  }
}

/** Stages the runner writes (`runstate.py` STAGES); `capped` is the build-cap end (PROGRAM-v5 v3 item 6). */
const STAGES = ["start", "content", "build", "review", "fix", "finish", "capped"]
const COUNTS = ["pages", "overlaps", "lost"]
const STATE_MAX = 64 * 1024
const JOURNAL_MAX = 4 * 1024 * 1024
/** smallint columns on the API side. */
const SMALL_MAX = 32_767

export const same = (a: string, b: string) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b

/** What a file's first bytes say it is, for the formats the executor accepts. */
export function sniff(head: Uint8Array): string | undefined {
  const starts = (...bytes: number[]) => bytes.every((b, i) => head[i] === b)
  const ascii = (at: number, text: string) => [...text].every((c, i) => head[at + i] === c.charCodeAt(0))
  if (ascii(0, "%PDF-")) return "pdf"
  if (starts(0x50, 0x4b, 0x03, 0x04)) return "zip"
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png"
  if (starts(0xff, 0xd8, 0xff)) return "jpeg"
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "gif"
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "webp"
  return undefined
}

/** Which file a path named when it was checked: volume and file id. */
type FileId = { readonly dev: bigint; readonly ino: bigint }

/**
 * A regular file's bytes through one handle. Oversize input is undefined unless `overflow` is `truncate`. With
 * `expected`, the opened file must be that checked file with no other hard links, or the read throws.
 */
export async function readCapped(
  file: string,
  max: number,
  expected?: FileId,
  overflow: "refuse" | "truncate" = "refuse",
): Promise<Uint8Array | undefined> {
  const handle = await open(file, "r")
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) throw new Error("not a regular file")
    // A link or junction swapped in after the check opens another file (review v5 F-101).
    if (expected && (info.dev !== expected.dev || info.ino !== expected.ino)) throw new Error("the file changed")
    if (expected && info.nlink > 1n) throw new Error("a hard link")
    if (info.size > BigInt(max) && overflow === "refuse") return undefined
    const size = Math.min(Number(info.size), max)
    const bytes = new Uint8Array(size)
    const { bytesRead } = await handle.read(bytes, 0, size, 0)
    return bytes.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

const inside = (root: string, file: string) => {
  const relative = path.relative(root, file)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

/**
 * The absolute path of a runner-named file in the run folder and the id of the file it named, or the reason it
 * is refused: relative, `/` or `\` (not both), no drive, `~`, `file:`, `%`, `.` or `..` segment; every component
 * a real folder or file, never a link or junction; the real path inside the real run folder.
 */
export async function runFile(
  folder: string,
  relative: unknown,
): Promise<{ file: string; id: FileId } | { refused: string }> {
  const refused = (reason: string) => ({ refused: reason })
  if (typeof relative !== "string" || relative.length === 0 || relative.length > 260) return refused("not a path")
  if (/[\u0000-\u001f%:~]/.test(relative) || path.isAbsolute(relative) || /^[\\/]/.test(relative))
    return refused("not a relative path")
  if (relative.includes("/") && relative.includes("\\")) return refused("mixed separators")
  const parts = relative.split(/[\\/]/)
  if (parts.some((part) => part === "" || part === "." || part === "..")) return refused("not a plain path")
  const root = await lstat(folder).catch(() => undefined)
  if (!root?.isDirectory() || root.isSymbolicLink()) return refused("the run folder changed")
  let at = folder
  let id: FileId = { dev: 0n, ino: 0n }
  for (const [index, part] of parts.entries()) {
    at = path.join(at, part)
    // A junction reads as a symbolic link through lstat on Windows.
    const info = await lstat(at, { bigint: true }).catch(() => undefined)
    if (!info) return refused("missing")
    if (info.isSymbolicLink()) return refused("a link")
    if (index < parts.length - 1 ? !info.isDirectory() : !info.isFile()) return refused("not a regular file")
    id = { dev: info.dev, ino: info.ino }
  }
  const [realRoot, real] = await Promise.all([realpath(folder), realpath(at)]).catch(() => [])
  if (!realRoot || !real || !inside(realRoot, real) || !same(path.relative(realRoot, real), parts.join(path.sep)))
    return refused("outside the run folder")
  return { file: at, id }
}

const READ_REFUSALS = new Set(["not a regular file", "the file changed", "a hard link"])

/** Why a run file was not accepted, with a stable kind for the API note code. */
type FileRefusal = { readonly refused: string; readonly kind: "refused" | "too_large" }

/**
 * A run file's bytes through one handle, at most `max`: the path rule checked before and after the read, and the
 * opened file the one the rule checked.
 */
export async function readRunFile(
  folder: string,
  relative: unknown,
  max: number,
  overflow: "refuse" | "truncate" = "refuse",
): Promise<Uint8Array | FileRefusal> {
  const found = await runFile(folder, relative)
  if ("refused" in found) return { ...found, kind: "refused" }
  const bytes = await readCapped(found.file, max, found.id, overflow).catch(
    (error: unknown): FileRefusal => ({
      refused: error instanceof Error && READ_REFUSALS.has(error.message) ? error.message : "unreadable",
      kind: "refused",
    }),
  )
  if (bytes === undefined) return { refused: "too large", kind: "too_large" }
  if (!(bytes instanceof Uint8Array)) return bytes
  // A component swapped for a link while the file was open.
  const again = await runFile(folder, relative)
  return "file" in again && same(again.file, found.file)
    ? bytes
    : { refused: "the run folder changed", kind: "refused" }
}

/** The runner's stage and counts for a beat; empty when there is no readable state yet. */
export async function runnerState(folder: string): Promise<{ stage?: string; counts?: Record<string, number> }> {
  const bytes = await readRunFile(folder, RUNNER_STATE_FILE, STATE_MAX).catch(() => undefined)
  if (!(bytes instanceof Uint8Array)) return {}
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as { stage?: unknown; counts?: unknown } | null
    const stage = typeof value?.stage === "string" && STAGES.includes(value.stage) ? value.stage : undefined
    const raw = (typeof value?.counts === "object" && value.counts !== null ? value.counts : {}) as Record<
      string,
      unknown
    >
    const counts = Object.fromEntries(
      COUNTS.flatMap((name) => {
        const n = raw[name]
        return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? [[name, n]] : []
      }),
    )
    return { ...(stage ? { stage } : {}), ...(Object.keys(counts).length ? { counts } : {}) }
  } catch {
    return {}
  }
}

/** How the runner ended, once its state says so: the stage and reply.md (absent when not written). */
export type RunnerEnd = { readonly stage: "finish" | "capped"; readonly text?: string }

/**
 * The runner's end, or undefined while its stage is not `finish` or `capped`. reply.md is read with the
 * run-file rule (inside the run folder, no link) and truncated at a UTF-8 boundary to `replyMax` bytes.
 */
export async function runnerEnd(folder: string, replyMax: number): Promise<RunnerEnd | undefined> {
  const { stage } = await runnerState(folder)
  if (stage !== "finish" && stage !== "capped") return undefined
  const bytes = await readRunFile(folder, RUNNER_REPLY_FILE, replyMax, "truncate").catch(() => undefined)
  const text = bytes instanceof Uint8Array ? new TextDecoder().decode(bytes, { stream: true }).trim() : ""
  return { stage, ...(text ? { text } : {}) }
}

/**
 * The files `.run/share.json` lists, as the runner wrote them: a JSON array of paths or `{ "files": [...] }`.
 * An absolute path inside the run folder becomes relative to it; every entry is checked by `runFile` at
 * upload. Undefined when share.json is missing, too large, or malformed.
 */
export async function shareList(folder: string): Promise<string[] | undefined> {
  const bytes = await readRunFile(folder, RUNNER_SHARE_FILE, STATE_MAX).catch(() => undefined)
  if (!(bytes instanceof Uint8Array)) return undefined
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown
    const list = Array.isArray(value) ? value : (value as { files?: unknown } | null)?.files
    if (!Array.isArray(list)) return undefined
    return list
      .filter((item): item is string => typeof item === "string" && item.length > 0)
      .map((item) => (path.isAbsolute(item) && inside(folder, item) ? path.relative(folder, item) : item))
  } catch {
    return undefined
  }
}

/** One journal line as the runner writes it (`runstate.py` emit). */
type Line = { readonly seq: number; readonly kind: EventKind } & Record<string, unknown>

/** Complete journal lines after `after`, in order, up to the first malformed line or gap. */
export async function journal(folder: string, after: number): Promise<Line[]> {
  const bytes = await readRunFile(folder, RUNNER_EVENTS_FILE, JOURNAL_MAX).catch(() => undefined)
  if (!(bytes instanceof Uint8Array)) return []
  const text = new TextDecoder().decode(bytes)
  // A last line without its newline is still being written.
  const lines = text.slice(0, text.lastIndexOf("\n") + 1).split("\n")
  const out: Line[] = []
  let expected = 1
  for (const raw of lines) {
    if (!raw.trim()) continue
    let line: Line
    try {
      line = JSON.parse(raw) as Line
    } catch {
      break
    }
    if (line?.seq !== expected || !["brief", "page", "review"].includes(line.kind)) break
    expected += 1
    if (line.seq > after) out.push(line)
  }
  return out
}

const small = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= SMALL_MAX ? value : undefined
const clip = (value: string, max: number) => [...value].slice(0, max).join("")

/** The event's text: the brief, or the review's verdict line and notes. */
function eventText(line: Line): string | undefined {
  if (line.kind === "brief") return typeof line.text === "string" ? line.text : undefined
  if (line.kind !== "review") return undefined
  const head = ["verdict", "gate", "ai", "q"]
    .filter((name) => typeof line[name] === "string" || typeof line[name] === "number")
    .map((name) => `${name}: ${line[name]}`)
    .join(" · ")
  const notes = typeof line.notes === "string" ? line.notes : ""
  return [head, notes].filter(Boolean).join("\n") || undefined
}

/** PURE. The E10 body of a journal line. */
export function eventRequest(
  line: Line,
  extra: { readonly attachmentId?: string; readonly noteCode?: PreviewNoteCode },
): EventRequest {
  const numbers = { pass: small(line.pass), page: small(line.page), pages: small(line.pages) }
  const text = eventText(line)
  return {
    seq: line.seq,
    kind: line.kind,
    ...Object.fromEntries(Object.entries(numbers).filter(([, n]) => n !== undefined)),
    ...(text ? { text: clip(text, PREVIEW_LIMITS.maxText) } : {}),
    ...(extra.noteCode ? { noteCode: extra.noteCode } : {}),
    ...(extra.attachmentId ? { attachmentId: extra.attachmentId } : {}),
  }
}

/** The page image of a journal line as a preview upload, or why it is not sent. */
export async function previewOf(folder: string, line: Line): Promise<UploadFile | FileRefusal> {
  const bytes = await readRunFile(folder, line.file, PREVIEW_LIMITS.maxPreviewBytes)
  if (!(bytes instanceof Uint8Array)) return bytes
  // The runner writes PNG pages only.
  if (sniff(bytes.subarray(0, 16)) !== "png") return { refused: "not a PNG image", kind: "refused" }
  if (typeof line.sha256 === "string" && createHash("sha256").update(bytes).digest("hex") !== line.sha256.toLowerCase())
    return { refused: "the image changed since the runner wrote it", kind: "refused" }
  return {
    name: path.basename(String(line.file)),
    bytes,
    engineAttachmentId: `preview:${line.seq}`,
    purpose: "preview",
  }
}

/** A run call: queued behind the run's other calls, given the current auth, its answered version kept. */
export type Call = <T extends { readonly version: number }>(job: (auth: ExecutorAuth) => Promise<T>) => Promise<T>

/** The server will never take this preview (a refusal other than auth, run state or a lost answer). */
const refusedUpload = (error: unknown) =>
  error instanceof ChatError &&
  error.status >= 400 &&
  error.status < 500 &&
  ![401, 404, 429].includes(error.status) &&
  !(error.status === 409 && error.conflict)

/**
 * Sends the journal lines after `sent`, one at a time, each saved once E10 took it. A lost answer, a moved
 * version or a refused key throws (the caller applies it; the next pass sends the line again, which E8 and
 * E10 answer as duplicates); so does a refused event (400 or a non-gap 422), which the caller treats as
 * the end of events for the run. Returns the last seq sent.
 */
export async function sendEvents(input: {
  readonly folder: string
  readonly sent: number
  readonly call: Call
  readonly upload: (auth: ExecutorAuth, file: UploadFile) => Promise<UploadResult>
  readonly event: (auth: ExecutorAuth, body: EventRequest) => Promise<EventResult>
  readonly save: (sent: number) => Promise<void>
  readonly stopped: () => boolean
  readonly warn: (line: string) => void
}): Promise<number> {
  let sent = input.sent
  for (const line of await journal(input.folder, sent)) {
    if (input.stopped() || line.seq > PREVIEW_LIMITS.maxEvents) break
    let attachmentId: string | undefined
    let noteCode: PreviewNoteCode | undefined
    if (line.kind === "page" && line.file !== undefined) {
      const file = await previewOf(input.folder, line)
      if ("refused" in file) {
        noteCode = file.kind === "too_large" ? "preview_too_large" : "preview_refused"
        input.warn(`executor: preview ${line.seq} not sent: ${file.refused}`)
      } else
        try {
          attachmentId = (await input.call((auth) => input.upload(auth, file))).attachmentId
        } catch (error) {
          if (!refusedUpload(error)) throw error
          noteCode = "preview_refused"
          input.warn(`executor: preview ${line.seq} not sent: server refused it (${(error as ChatError).status})`)
        }
    }
    try {
      await input.call((auth) => input.event(auth, eventRequest(line, { attachmentId, noteCode })))
    } catch (error) {
      // A gap keeps the cursor so the missing seq can land on a later pass. Other 422 refusals
      // would repeat forever, so the caller stops stage events for this run.
      if (error instanceof ChatError && error.status === 422) {
        if (error.expectedSeq !== undefined) {
          input.warn(`executor: stage event ${line.seq} is out of order (expected ${error.expectedSeq})`)
          break
        }
        input.warn(`executor: stage event ${line.seq} was refused (422)`)
        throw error
      }
      // A 400 stored nothing, so every later seq would be a gap: keep the cursor and let the caller stop events.
      if (error instanceof ChatError && error.status === 400) {
        input.warn(`executor: stage event ${line.seq} was refused (400)`)
        throw error
      }
      // A 409 with no run-state code is another body for this seq, which the server already holds: skip it.
      if (!(error instanceof ChatError && error.status === 409 && !error.conflict)) throw error
      input.warn(`executor: stage event ${line.seq} was refused (409)`)
    }
    sent = line.seq
    await input.save(sent)
  }
  return sent
}
