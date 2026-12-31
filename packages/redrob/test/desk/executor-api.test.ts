import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { AccessTokens, ChatApi, ChatError, type TokenStore } from "../../src/desk/auth"
import type { ExecutorAuth } from "../../src/desk/executor-contract"

// E5-E9 over HTTP (SPEC-P1-P5 v4, section 2): controller `chat/executor-runs`, the run secret in `X-Run-Secret`.
const RUN = "0b3c9f4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f"
const DIGEST = "a".repeat(64)
const SECRET = "s".repeat(43)
const auth: ExecutorAuth = { runId: RUN, secret: SECRET, machineId: "m_1", version: 4, packageDigest: DIGEST }

type Seen = {
  method: string
  path: string
  query: Record<string, string>
  bearer: string | null
  secret: string | null
  json?: Record<string, unknown>
  form?: Record<string, string>
  file?: { name: string; bytes: number[] }
}

const claimJson = {
  id: RUN,
  version: 2,
  status: "claimed",
  skill: { name: "kbd", version: "1.0.0", entry: "scripts/run.py", fingerprint: "0011aabb" },
  executorSecret: SECRET,
  requestText: "Make the brief",
  attachments: [],
  packageDigest: DIGEST,
  grantAccepted: true,
  effort: null,
  limits: { maxFiles: 12, maxFileBytes: 10485760, maxBytes: 62914560, maxScriptRuns: 60, lifetimeMinutes: 60 },
}

let server: ReturnType<typeof Bun.serve>
let base = ""
let seen: Seen[] = []
/** The next answers of the chat routes, in order; then 200 with `ok`. */
let answers: Response[] = []
let ok: () => Response = () => Response.json({})
let minted = 0

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/oauth/token") return Response.json({ access_token: `a${++minted}`, expires_in: 3600 })
      const entry: Seen = {
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        bearer: req.headers.get("authorization"),
        secret: req.headers.get("x-run-secret"),
      }
      const type = req.headers.get("content-type") ?? ""
      if (type.startsWith("application/json")) entry.json = (await req.json()) as Record<string, unknown>
      if (type.startsWith("multipart/form-data")) {
        const form = await req.formData()
        entry.form = {}
        for (const [name, value] of form.entries()) {
          if (typeof value === "string") {
            entry.form[name] = value
            continue
          }
          const file = value as unknown as File
          entry.file = { name: file.name, bytes: [...new Uint8Array(await file.arrayBuffer())] }
        }
      }
      seen.push(entry)
      return answers.shift() ?? ok()
    },
  })
  base = `http://localhost:${server.port}`
})

afterAll(() => void server?.stop())

let api: ChatApi
beforeEach(() => {
  seen = []
  answers = []
  minted = 0
  ok = () => Response.json({})
  const values = new Map([["refreshToken", "r1"]])
  const store: TokenStore = {
    get: async (key) => values.get(key),
    set: async (key, value) => void values.set(key, value),
    delete: async (key) => void values.delete(key),
  }
  api = new ChatApi(base, new AccessTokens(base, store))
})

const runPath = (rest: string) => `/chat/executor-runs/${RUN}/${rest}`

describe("ChatApi executor routes", () => {
  test("E5 claims with the nonce, retries with the run secret, refuses a malformed answer", async () => {
    ok = () => Response.json(claimJson)
    const body = { nonce: "n".repeat(43), machineId: "m_1", packageDigest: DIGEST, engineVersion: "1.0", caps: ["run-claim/1"] }
    expect(await api.executorClaim(RUN, body)).toEqual(claimJson as never)
    await api.executorClaim(RUN, { ...body, nonce: undefined }, SECRET)
    expect(seen.map(({ method, path, secret, bearer }) => ({ method, path, secret, bearer }))).toEqual([
      { method: "POST", path: runPath("claim"), secret: null, bearer: "Bearer a1" },
      { method: "POST", path: runPath("claim"), secret: SECRET, bearer: "Bearer a1" },
    ])
    expect(seen[0]!.json).toEqual(body)

    ok = () => Response.json({ ...claimJson, limits: null })
    const refused = await api.executorClaim(RUN, body).catch((error) => error)
    expect(refused).toBeInstanceOf(ChatError)
    expect(refused.status).toBe(502)
    ok = () => new Response("not json", { status: 200 })
    expect(await api.executorClaim(RUN, body).catch((error) => error)).toBeInstanceOf(Error)
  })

  test("E6 sends machineId, version and digest as query fields", async () => {
    ok = () => Response.json({ url: "https://files.example/x", expiresIn: 60 })
    expect(await api.executorInputUrl(auth, "att/1")).toEqual({ url: "https://files.example/x", expiresIn: 60 })
    expect(seen[0]).toMatchObject({
      method: "GET",
      path: runPath("inputs/att%2F1/url"),
      query: { machineId: "m_1", version: "4", digest: DIGEST },
      secret: SECRET,
    })
    ok = () => Response.json({ expiresIn: 60 })
    expect((await api.executorInputUrl(auth, "att").catch((error) => error)).status).toBe(502)
  })

  test("E7 and E9 carry the proof fields in the body", async () => {
    const beat = { status: "running", version: 5, cancelRequested: false, leaseUntil: null }
    answers = [Response.json(beat)]
    expect(await api.executorProgress(auth, { seq: 1, stage: "working", sessionId: "ses_1" })).toEqual(beat as never)
    await api.executorFinish(auth, { completionVersion: 1, status: "done", text: "Done.", files: ["att_1"] })
    expect(seen.map(({ path, secret, json }) => ({ path, secret, json }))).toEqual([
      {
        path: runPath("progress"),
        secret: SECRET,
        json: { machineId: "m_1", version: 4, packageDigest: DIGEST, seq: 1, stage: "working", sessionId: "ses_1" },
      },
      {
        path: runPath("finish"),
        secret: SECRET,
        json: {
          machineId: "m_1",
          version: 4,
          packageDigest: DIGEST,
          completionVersion: 1,
          status: "done",
          text: "Done.",
          files: ["att_1"],
        },
      },
    ])
  })

  test("E8 sends one multipart file with the proof fields and engineAttachmentId", async () => {
    answers = [Response.json({ attachmentId: "att_1", duplicate: false, version: 5 }, { status: 201 })]
    const uploaded = await api.executorUpload(auth, {
      name: "brief.docx",
      bytes: new Uint8Array([1, 2, 3]),
      engineAttachmentId: "eng_1",
    })
    expect(uploaded).toEqual({ attachmentId: "att_1", duplicate: false, version: 5 })
    expect(seen[0]).toMatchObject({
      method: "POST",
      path: runPath("files"),
      secret: SECRET,
      form: { machineId: "m_1", version: "4", packageDigest: DIGEST, engineAttachmentId: "eng_1" },
      file: { name: "brief.docx", bytes: [1, 2, 3] },
    })
  })

  test("a 401 refreshes the bearer once; a run key the API keeps refusing stays a 401", async () => {
    answers = [new Response("", { status: 401 })]
    await api.executorFinish(auth, { completionVersion: 1, status: "failed" })
    expect(seen.map((entry) => entry.bearer)).toEqual(["Bearer a1", "Bearer a2"])

    seen = []
    answers = [new Response("", { status: 401 }), new Response("", { status: 401 })]
    const refused = await api.executorFinish(auth, { completionVersion: 1, status: "failed" }).catch((error) => error)
    expect(refused).toBeInstanceOf(ChatError)
    expect(refused.status).toBe(401)
    expect(seen).toHaveLength(2)
    expect(seen.every((entry) => entry.secret === SECRET)).toBe(true)
  })

  test("a 409 carries its conflict body only when it is one", async () => {
    const moved = { statusCode: 409, code: "moved", message: "moved", status: "running", version: 9 }
    answers = [Response.json(moved, { status: 409 })]
    const conflict = await api.executorProgress(auth, { seq: 2, stage: "working" }).catch((error) => error)
    expect(conflict).toBeInstanceOf(ChatError)
    expect(conflict.status).toBe(409)
    expect(conflict.conflict).toEqual(moved)

    answers = [Response.json({ statusCode: 409, code: "claim", message: "no" }, { status: 409 })]
    const other = await api.executorProgress(auth, { seq: 3, stage: "working" }).catch((error) => error)
    expect(other.status).toBe(409)
    expect(other.conflict).toBeUndefined()
    answers = [new Response("<html>", { status: 409 })]
    expect((await api.executorProgress(auth, { seq: 4, stage: "working" }).catch((error) => error)).conflict).toBeUndefined()
  })
})
