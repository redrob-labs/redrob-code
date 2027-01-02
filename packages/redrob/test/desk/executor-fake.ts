// Fakes for the executor tests (PROGRAM-v6): a Chat API that records calls and an engine with one session.
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  ExecutorRunner,
  executorPath,
  type ExecutorDaemon,
  type ExecutorOptions,
  type InstalledPackage,
} from "../../src/desk/executor"
import type {
  ClaimRequest,
  ClaimResult,
  ExecutorAuth,
  FinishRequest,
  UploadFile,
} from "../../src/desk/executor-contract"
import { settingsPath } from "../../src/desk/settings"

export const quiet = { info: () => undefined, warn: () => undefined }
export const RUN = "0b3c9f4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f"
export const RUN2 = "1c4da05f-2b3c-4d4e-9f0a-1b2c3d4e5f60"
export const DIGEST = "a".repeat(64)
export const OTHER = "b".repeat(64)
export const NONCE = "n".repeat(43)

export const claim: ClaimResult = {
  id: RUN,
  version: 3,
  status: "claimed",
  skill: { name: "kbd", version: "1.0.0", entry: "scripts/run.py", fingerprint: "0011aabb" },
  executorSecret: "s".repeat(43),
  requestText: "Make the brief",
  attachments: [],
  packageDigest: DIGEST,
  grantAccepted: false,
  limits: { maxFiles: 12, maxFileBytes: 10485760, maxBytes: 62914560, maxScriptRuns: 60, lifetimeMinutes: 60 },
}

export const installed: InstalledPackage = { root: tmpdir(), digest: DIGEST, version: "1.0.0" }

export function fakeChat(answer: (id: string) => ClaimResult = () => claim) {
  const calls: string[] = []
  const claims: ClaimRequest[] = []
  const finishes: FinishRequest[] = []
  const uploads: UploadFile[] = []
  const chat = {
    executorClaim: async (id: string, body: ClaimRequest) => {
      calls.push("claim")
      claims.push(body)
      return { ...answer(id), id }
    },
    executorInputUrl: async () => ({ url: "", expiresIn: 0 }),
    executorProgress: async (auth: ExecutorAuth, body: { stage: string }) => {
      calls.push(`beat ${body.stage}`)
      return { status: "running" as const, version: auth.version + 1, cancelRequested: false, leaseUntil: null }
    },
    executorUpload: async (auth: ExecutorAuth, file: UploadFile) => {
      calls.push(`upload ${file.name}`)
      uploads.push(file)
      return { attachmentId: `att-${file.engineAttachmentId}`, duplicate: false, version: auth.version + 1 }
    },
    executorEvent: async (auth: ExecutorAuth) => ({ duplicate: false, version: auth.version + 1 }),
    executorFinish: async (_auth: ExecutorAuth, body: FinishRequest) => {
      calls.push(`finish ${body.status}`)
      finishes.push(body)
    },
  }
  return { chat, calls, claims, finishes, uploads }
}

export type Session = {
  /** Whether `/api/session/active` lists the session. */
  running: boolean
  /** The folder the session was created in. */
  folder: string
  /** Every request body `POST /session` received. */
  created: unknown[]
  /** Prompt texts sent. */
  prompts: string[]
  interrupts: number
}

/**
 * An engine whose session runs one turn: `onPrompt` gets the run folder (the runner writes its files there); the
 * session stays active until `onPrompt` resolves unless `hold` keeps it active (E3: the runner finished while the
 * model is still going), then goes idle with `modelText` as the model's last message.
 */
export function fakeDaemon(
  calls: string[],
  onPrompt: (folder: string, session: Session) => Promise<void>,
  options: { modelText?: string; hold?: boolean; interruptStops?: boolean } = {},
) {
  const session: Session = { running: false, folder: "", created: [], prompts: [], interrupts: 0 }
  const daemon: ExecutorDaemon = {
    raw: (async (method: string, p: string, body?: unknown) => {
      if (method === "POST" && p.startsWith("/session?directory=")) {
        calls.push("create")
        session.folder = decodeURIComponent(p.slice("/session?directory=".length))
        session.created.push(body)
        return { status: 200, body: { id: "ses_run" } }
      }
      if (p.endsWith("/prompt")) {
        session.prompts.push((body as { prompt: { text: string } }).prompt.text)
        session.running = true
        void onPrompt(session.folder, session).then(() => {
          if (!options.hold) session.running = false
        })
        return { status: 200, body: {} }
      }
      if (p.endsWith("/interrupt")) {
        calls.push("interrupt")
        session.interrupts += 1
        if (options.interruptStops !== false) session.running = false
        return { status: 204 }
      }
      if (p === "/api/session/active") return { status: 200, body: { data: session.running ? { ses_run: {} } : {} } }
      if (p.endsWith("/context"))
        return {
          status: 200,
          body: {
            data: [
              {
                type: "assistant",
                time: { completed: 1 },
                content: [{ type: "text", text: options.modelText ?? "model said this" }],
              },
            ],
          },
        }
      return { status: 404 }
    }) as ExecutorDaemon["raw"],
  }
  return { daemon, session }
}

export async function runner(
  chat: ReturnType<typeof fakeChat>["chat"],
  daemon: ExecutorDaemon,
  options: ExecutorOptions & { pkg?: () => InstalledPackage | undefined } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "exec-"))
  const { pkg, ...rest } = options
  const r = new ExecutorRunner(chat, daemon, quiet, {
    pollMs: 1,
    beatMs: 1_000,
    interruptWaitMs: 200,
    installed: async () => (pkg ? pkg() : installed),
    runRoot: async () => root,
    install: async () => undefined,
    preload: async () => true,
    attachments: () => [],
    ...rest,
  })
  return { r, root }
}

export const journal = async () =>
  JSON.parse(await readFile(executorPath(), "utf8").catch(() => '{"runs":{}}')) as { runs: Record<string, unknown> }

export async function wakeAndSettle(r: ExecutorRunner, digest = DIGEST, runId = RUN, skill = "kbd") {
  await r.wake({ v: 1, runId, nonce: NONCE, skill, digest })
  await Promise.all([...r.running])
}

export async function cleanup(root: string) {
  await rm(executorPath(), { force: true })
  await rm(settingsPath(), { force: true })
  await rm(root, { recursive: true, force: true })
}
