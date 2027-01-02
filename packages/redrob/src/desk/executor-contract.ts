/**
 * Executor runs, engine side (SPEC-P1-P5 v4, redrob-chat `apps/api/src/executor-runs/contract.ts`).
 * The Chat API owns the run; this machine claims it from a `desk.run` wake, reports progress,
 * uploads results and finishes it. Frozen contract shared by the builders: types and constants only.
 */

/**
 * Capability this engine advertises in `desk.machine` `caps` and sends with each claim. `/2` (PROGRAM-v5):
 * the write-then-run barrier, the end on the runner's `finish`/`capped` with `share.json` uploads and reply.md,
 * and `package_unavailable`. Chat routes PC runs only to a `/2` engine; `/1` is an old engine.
 */
export const RUN_CAPABILITY = "run-claim/2"
/** Relay namespace of the wake frame. */
export const DESK_RUN_NAMESPACE = "desk.run"
/** The only sender a wake frame is accepted from. */
export const RELAY_SENDER = "relay"
/** Header carrying the per-run executor secret on claim retry and every later call. */
export const RUN_SECRET_HEADER = "X-Run-Secret"
/** Progress beat interval. */
export const BEAT_INTERVAL_MS = 30_000
/** Restart recovery waits at most this long for an interrupted session to stop. */
export const INTERRUPT_WAIT_MS = 30_000
/** Journal of claimed runs, beside hive.json. */
export const EXECUTOR_JOURNAL = "executor.json"

/** Context import limits (spec 6.3 step 5). */
export const IMPORT_LIMITS = {
  maxFiles: 20,
  maxFileBytes: 25 * 1024 * 1024,
  maxRunBytes: 100 * 1024 * 1024,
  connectTimeoutMs: 15_000,
  idleReadTimeoutMs: 30_000,
  maxNameLength: 120,
} as const

/** File extensions the import accepts. */
export const IMPORT_EXTENSIONS: readonly string[] = [
  "pdf", "docx", "doc", "xlsx", "xls", "pptx", "ppt", "hwp", "hwpx",
  "png", "jpg", "jpeg", "gif", "webp", "txt", "md", "csv", "json",
]

/** At most this many result files are uploaded; the rest go into `omitted`. */
export const MAX_RESULT_FILES = 12

export const INTERRUPTED_TEXT =
  "Redrob stopped on this computer before the run finished (the app or the computer restarted)."
export const STOPPED_ANSWERING_TEXT = "Redrob Drive stopped answering; the PC run was not finished."

export type RunStatus =
  | "offered"
  | "accepted"
  | "claimed"
  | "running"
  | "completing"
  | "completed"
  | "failed"
  | "cancelled"
  | "expired"

export type FinishStatus = "done" | "failed" | "cancelled"

/** Payload of a `desk.run` frame. */
export type DeskRunPayload = {
  readonly v: 1
  readonly runId: string
  readonly nonce: string
  readonly skill: string
  /** Bare 64-hex archive digest. */
  readonly digest: string
}

export type RunLimits = {
  readonly maxFiles: number
  readonly maxFileBytes: number
  readonly maxBytes: number
  readonly maxScriptRuns: number
  readonly lifetimeMinutes: number
}

export type RunInput = { readonly id: string; readonly name: string; readonly size: number; readonly mime: string }

/** E5 response (subset the engine reads). `executorSecret` comes only on the first claim. */
export type ClaimResult = {
  readonly id: string
  readonly version: number
  readonly status: RunStatus
  readonly skill: { readonly name: string; readonly version: string; readonly entry: string | null; readonly fingerprint: string }
  readonly executorSecret?: string
  readonly requestText: string
  readonly attachments: readonly RunInput[]
  readonly packageDigest: string
  readonly grantAccepted: boolean
  readonly limits: RunLimits
}

export type ClaimRequest = {
  readonly nonce?: string
  readonly machineId: string
  readonly packageDigest: string
  readonly engineVersion: string
  readonly caps: readonly string[]
}

/** Fields every post-claim call carries besides the secret header. */
export type ExecutorAuth = {
  readonly runId: string
  readonly secret: string
  readonly machineId: string
  readonly version: number
  readonly packageDigest: string
}

export type ProgressRequest = {
  readonly seq: number
  readonly stage: string
  readonly summary?: string
  readonly counts?: Readonly<Record<string, number>>
  readonly sessionId?: string
  readonly folderName?: string
}

export type Beat = {
  readonly status: RunStatus
  readonly version: number
  readonly cancelRequested: boolean
  readonly leaseUntil: string | null
}

/** 409 body of executor routes; state fields only for `stopped` and `moved`. */
export type BeatConflict = {
  readonly statusCode: 409
  readonly code: "stopped" | "moved" | "machine"
  readonly message: string
  readonly status?: RunStatus
  readonly version?: number
  readonly cancelRequested?: boolean
  readonly leaseUntil?: string | null
}

export type UploadFile = {
  readonly name: string
  readonly bytes: Uint8Array
  readonly engineAttachmentId: string
  /** E8 form field; absent = `result`. */
  readonly purpose?: UploadPurpose
}

export type UploadResult = { readonly attachmentId: string; readonly duplicate: boolean; readonly version: number }

export type FinishRequest = {
  readonly completionVersion: number
  readonly status: FinishStatus
  readonly text?: string
  readonly error?: string
  readonly files?: readonly string[]
  readonly omitted?: ReadonlyArray<{ readonly name: string; readonly reason: string }>
}

/** One claimed run as kept in the journal. The secret is written before any other call. */
export type ExecutorJournalEntry = {
  readonly at: number
  readonly version: number
  readonly digest: string
  readonly secret?: string
  readonly sessionId?: string
  readonly interrupted?: boolean
  readonly finish?: FinishRequest
}

/** Chat API calls the runner makes (implemented on ChatApi in desk/auth.ts). */
export type ExecutorChatApi = {
  readonly executorClaim: (runId: string, body: ClaimRequest, secret?: string) => Promise<ClaimResult>
  readonly executorInputUrl: (auth: ExecutorAuth, attachmentId: string) => Promise<{ url: string; expiresIn: number }>
  readonly executorProgress: (auth: ExecutorAuth, body: ProgressRequest) => Promise<Beat>
  readonly executorUpload: (auth: ExecutorAuth, file: UploadFile) => Promise<UploadResult>
  readonly executorFinish: (auth: ExecutorAuth, body: FinishRequest) => Promise<void>
  readonly executorEvent: (auth: ExecutorAuth, body: EventRequest) => Promise<EventResult>
}

// ------------------------------------------------------------------ stage events (SPEC-WAVE-C C3)

/** E8 form field `purpose`; absent = `result`. */
export type UploadPurpose = "result" | "preview"

/** Runner stage event kinds (`.run/events.jsonl`). */
export type EventKind = "brief" | "page" | "review"

/** Preview upload limits; the API enforces the same numbers. */
export const PREVIEW_LIMITS = {
  maxPreviews: 40,
  maxPreviewBytes: 1_572_864,
  maxPreviewTotal: 26_214_400,
  maxLongSidePx: 2_400,
  maxPixels: 4_000_000,
  mimes: ["image/png"],
  maxEvents: 200,
  maxText: 4_000,
} as const

/** Runner state and journal files under the run folder. */
export const RUNNER_STATE_FILE = ".run/state.json"
export const RUNNER_EVENTS_FILE = ".run/events.jsonl"
/**
 * Written by the runner at `finish` and at the build-cap `capped` stage (PROGRAM-v5 D7): the run's files to
 * upload, as paths inside the run folder (`["out.docx", "report.md"]` or `{ "files": [...] }`).
 */
export const RUNNER_SHARE_FILE = ".run/share.json"
/**
 * The runner's answer text, posted as the run text instead of the model's last message once the runner's
 * stage is `finish` or `capped` and the session is idle (PROGRAM-v5 C2).
 */
export const RUNNER_REPLY_FILE = "reply.md"

/** Finish reason when the card's package is not installed after one digest-bound install (PROGRAM-v6 H1). */
export const PACKAGE_UNAVAILABLE = "package_unavailable"
export const PACKAGE_UNAVAILABLE_TEXT = "This skill changed before it could run. Run it again from Chat."
/** Finish reason when a run of the same skill with another digest is still going here (PROGRAM-v6 H1). */
export const PREVIOUS_VERSION_RUNNING_TEXT = "이 스킬의 이전 버전이 아직 실행 중이에요. 끝난 뒤 다시 눌러 주세요."
export const REPLY_MISSING_TEXT = "The runner finished without writing reply.md."
export const BUILD_CAPPED_TEXT = "The build cap was reached; the document did not pass its checks."
/** Interval at which the engine tails the runner journal (a local file read; Chat calls only for new lines). */
export const EVENT_TAIL_MS = 1_000

/** E10 body besides ExecutorAuth. */
export type PreviewNoteCode = "preview_refused" | "preview_too_large"

export type EventRequest = {
  readonly seq: number
  readonly kind: EventKind
  readonly pass?: number
  readonly page?: number
  readonly pages?: number
  readonly text?: string
  /** Stable localization key; prose stays in engine logs. */
  readonly noteCode?: PreviewNoteCode
  readonly attachmentId?: string
}

export type EventResult = { readonly duplicate: boolean; readonly version: number }

/** Session metadata key the hand-off writes at create (immutable once set, spec 6.7). */
export const SESSION_METADATA_KEY = "redrob"
export type SessionRunMetadata = { readonly runId: string; readonly skill: string }
