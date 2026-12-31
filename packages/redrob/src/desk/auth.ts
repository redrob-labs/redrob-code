/**
 * Sign-in for the desk relay, and the two chat API calls the daemon makes
 * (redrob-mobile `docs/desk-relay.md`, section 1).
 *
 * The chat API's `/mobile/*` routes sit behind its user JWT guard, which takes redrob-auth tokens
 * of the `REDROB_AUTH_DESKTOP_CLIENTS` clients. The Console key the `redrob` provider spends (and
 * sharing sends) is not one of those, so the daemon signs in as the public `redrob-code` desktop
 * client: RFC 8628 device grant once (`POST /desk/login` from the launcher, or `redrob desk login`),
 * `refresh_token` grant after that.
 * Redrob Desktop can instead hand over its own access token (`PUT /desk/token`, `AppToken`); that
 * one is held in memory only and used first while valid.
 * Only the refresh token is kept, in the secret store (`~/.redrob/channels/secrets.json`, 0600)
 * under `desk.refreshToken`. redrob-auth rotates it on every refresh, so every refresh writes the
 * new one back before the access token is used.
 */
import { Flag } from "@redrob-code/core/flag/flag"
import { DEFAULT_CHAT_API_URL } from "@/share/share-next"
import {
  RUN_SECRET_HEADER,
  type Beat,
  type BeatConflict,
  type ClaimRequest,
  type ClaimResult,
  type EventRequest,
  type EventResult,
  type ExecutorAuth,
  type FinishRequest,
  type ProgressRequest,
  type UploadFile,
  type UploadResult,
} from "./executor-contract"

export const CLIENT_ID = "redrob-code"
export const SCOPE = "openid profile email"
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"

const PROD_ISSUER = "https://auth.redrob.io"
const DEV_ISSUER = "https://devauth.redrob.io"

/** Where the daemon signs in and which chat API it asks for tickets and pushes. */
export function endpoints(env: NodeJS.ProcessEnv = process.env): { issuer: string; chatApi: string } {
  // Same chat API sharing uses: `REDROB_CHAT_API_URL`, else production.
  const chatApi = (Flag.REDROB_CHAT_API_URL ?? DEFAULT_CHAT_API_URL).replace(/\/+$/, "")
  const dev = new URL(chatApi).hostname.split(/[.-]/).includes("dev")
  const issuer = (env.REDROB_AUTH_ISSUER?.trim() || (dev ? DEV_ISSUER : PROD_ISSUER)).replace(/\/+$/, "")
  return { issuer, chatApi }
}

export type TokenSet = {
  readonly accessToken: string
  readonly refreshToken?: string
  readonly expiresAt: number
  /** From the `id_token`, when the issuer sent one. Shown by `GET /desk/status`. */
  readonly email?: string
}

/** The `email` claim of an ID token. Read only for display; the token came straight from the issuer over TLS. */
function emailOf(idToken: unknown): string | undefined {
  if (typeof idToken !== "string") return undefined
  const part = idToken.split(".")[1]
  if (!part) return undefined
  try {
    const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { email?: unknown }
    return typeof claims.email === "string" && claims.email ? claims.email : undefined
  } catch {
    return undefined
  }
}

export type DeviceAuthorization = {
  readonly deviceCode: string
  readonly userCode: string
  readonly verificationUriComplete: string
  readonly expiresAt: number
  readonly intervalMs: number
}

export class AuthError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ? `${code}: ${message}` : code)
  }
}

async function post(issuer: string, path: string, form: Record<string, string>) {
  const response = await fetch(`${issuer}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(20_000),
  })
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
  return { ok: response.ok, status: response.status, body }
}

function tokens(body: Record<string, unknown>, now: number): TokenSet {
  const accessToken = typeof body.access_token === "string" ? body.access_token : ""
  if (!accessToken) throw new AuthError("invalid_response", "no access_token in the token response")
  const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3600
  const email = emailOf(body.id_token)
  return {
    accessToken,
    ...(email ? { email } : {}),
    ...(typeof body.refresh_token === "string" && body.refresh_token ? { refreshToken: body.refresh_token } : {}),
    expiresAt: now + expiresIn * 1000,
  }
}

function oauthError(body: Record<string, unknown>, status: number): AuthError {
  const code = typeof body.error === "string" ? body.error : `http_${status}`
  return new AuthError(code, typeof body.error_description === "string" ? body.error_description : undefined)
}

export async function startDeviceLogin(issuer: string): Promise<DeviceAuthorization> {
  const result = await post(issuer, "/oauth/device_authorization", { client_id: CLIENT_ID, scope: SCOPE })
  if (!result.ok) throw oauthError(result.body, result.status)
  const b = result.body
  const deviceCode = typeof b.device_code === "string" ? b.device_code : ""
  const userCode = typeof b.user_code === "string" ? b.user_code : ""
  const verificationUri = typeof b.verification_uri === "string" ? b.verification_uri : ""
  if (!deviceCode || !userCode || !verificationUri)
    throw new AuthError("invalid_response", "incomplete device authorization")
  return {
    deviceCode,
    userCode,
    verificationUriComplete:
      typeof b.verification_uri_complete === "string" ? b.verification_uri_complete : verificationUri,
    expiresAt: Date.now() + (typeof b.expires_in === "number" ? b.expires_in : 600) * 1000,
    intervalMs: (typeof b.interval === "number" && b.interval > 0 ? b.interval : 5) * 1000,
  }
}

/** Poll the token endpoint until the person approves, denies, or the code expires. */
export async function finishDeviceLogin(issuer: string, device: DeviceAuthorization): Promise<TokenSet> {
  let interval = device.intervalMs
  while (Date.now() < device.expiresAt) {
    await new Promise((resolve) => setTimeout(resolve, interval))
    const result = await post(issuer, "/oauth/token", {
      grant_type: DEVICE_GRANT,
      device_code: device.deviceCode,
      client_id: CLIENT_ID,
    }).catch(() => undefined)
    if (!result) continue
    if (result.ok) return tokens(result.body, Date.now())
    const error = oauthError(result.body, result.status)
    if (error.code === "authorization_pending") continue
    if (error.code === "slow_down") {
      interval += 5_000
      continue
    }
    throw error
  }
  throw new AuthError("expired_token", "the sign-in code expired")
}

export type TokenStore = {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

/** Access tokens closer than this to expiry are not used. */
const EXPIRY_MARGIN_MS = 60_000

/**
 * The access token Redrob Desktop hands the engine (`PUT /desk/token`): the desktop's own
 * redrob-auth sign-in (client `redrob-desktop`), which the chat API accepts too. Memory only:
 * never written to disk, never logged. The app pushes a fresh one every few minutes.
 */
export class AppToken {
  private value?: { readonly accessToken: string; readonly expiresAt: number; readonly email?: string }
  private rejected = false

  set(accessToken: string, expiresAt: number, email?: string): void {
    this.value = { accessToken, expiresAt, ...(email ? { email } : {}) }
    this.rejected = false
  }

  clear(): void {
    this.value = undefined
    this.rejected = false
  }

  /** The app has handed a token over, valid or not. */
  get present(): boolean {
    return this.value !== undefined
  }

  /** The token, unless the chat API refused it or it is within a minute of expiry. */
  usable(now = Date.now()): string | undefined {
    const value = this.value
    if (!value || this.rejected || value.expiresAt - EXPIRY_MARGIN_MS <= now) return undefined
    return value.accessToken
  }

  get email(): string | undefined {
    return this.value?.email
  }

  /** True when `token` is this one; it stays unused until the app pushes another. */
  reject(token: string): boolean {
    if (this.value?.accessToken !== token) return false
    this.rejected = true
    return true
  }
}

/**
 * Hands out a valid access token, refreshing from the stored refresh token near expiry. Concurrent
 * callers share one refresh, since a rotated refresh token can only be spent once.
 */
export class AccessTokens {
  private current?: TokenSet
  private inflight?: Promise<TokenSet>

  constructor(
    private readonly issuer: string,
    private readonly store: TokenStore,
    /** An access token Redrob Desktop pushed (`PUT /desk/token`); used first while it is valid. */
    private readonly app?: AppToken,
  ) {}

  async get(): Promise<string> {
    const app = this.app?.usable()
    if (app) return app
    if (this.current && this.current.expiresAt - 60_000 > Date.now()) return this.current.accessToken
    return (await this.renew()).accessToken
  }

  /** The chat API refused `token` (401): drop it so the next `get` refreshes or waits for the app. */
  invalidate(token?: string): void {
    if (token !== undefined && this.app?.reject(token)) return
    this.current = undefined
  }

  private renew(): Promise<TokenSet> {
    if (!this.inflight) {
      this.inflight = (async () => {
        const stored = await this.store.get("refreshToken")
        if (!stored) {
          // Only the app's token, and it ran out: not fatal, the app pushes a fresh one soon.
          if (this.app?.present) throw new AuthError("waiting_for_app", "waiting for a fresh token from Redrob Desktop")
          throw new AuthError("signed_out", "run: redrob desk login")
        }
        const result = await post(this.issuer, "/oauth/token", {
          grant_type: "refresh_token",
          refresh_token: stored,
          client_id: CLIENT_ID,
        })
        if (!result.ok) {
          const error = oauthError(result.body, result.status)
          // The account no longer accepts this token (signed out on every device, revoked): forget
          // it, so the status says signed out and Redrob Drive's tray offers to sign in again,
          // instead of "signed in" with a relay that never connects. Only if no new sign-in
          // replaced it meanwhile.
          if (error.code === "invalid_grant" && (await this.store.get("refreshToken")) === stored) {
            await this.store.delete("refreshToken")
            await this.store.delete("email")
          }
          throw error
        }
        const next = tokens(result.body, Date.now())
        if (next.refreshToken) await this.store.set("refreshToken", next.refreshToken)
        if (next.email) await this.store.set("email", next.email)
        this.current = next
        return next
      })().finally(() => {
        this.inflight = undefined
      })
    }
    return this.inflight
  }
}

/** `POST /mobile/relay-ticket` answer: the Design ticket DTO plus the room. */
export type RelayTicket = {
  readonly url: string
  readonly ticket: string
  readonly expiresAt: string
  readonly role: string
  readonly peerId: string
  readonly room: string
}

/** A schedule firing for this machine (redrob-chat `HiveRunJson`). `prompt` already ends with the new-chat guide. */
export type HiveRun = {
  readonly id: string
  readonly scheduleId: string
  readonly chatId: string
  readonly name: string
  readonly prompt: string
  readonly dueAt: string
  readonly status: string
}

/** redrob-chat `FinishHiveRunDto`. */
export type HiveFinish = {
  readonly machineId: string
  readonly status: "done" | "failed"
  readonly error?: string
  readonly text?: string
}

function isHiveRun(value: unknown): value is HiveRun {
  if (typeof value !== "object" || value === null) return false
  const run = value as Record<string, unknown>
  return typeof run.id === "string" && typeof run.prompt === "string" && typeof run.scheduleId === "string"
}

export class ChatError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The parsed 409 body of an executor route (`BeatConflictJson`), when it was one. */
    readonly conflict?: BeatConflict,
    /** Stable machine-readable error code from the response body. */
    readonly code?: string,
    /** The next sequence the API expects on a 422 gap. */
    readonly expectedSeq?: number,
  ) {
    super(message)
  }
}

/** A 409 body with one of the executor conflict codes; undefined for anything else. */
function conflictOf(body: unknown): BeatConflict | undefined {
  if (typeof body !== "object" || body === null) return undefined
  const value = body as Record<string, unknown>
  if (value.code !== "stopped" && value.code !== "moved" && value.code !== "machine") return undefined
  return value as BeatConflict
}

function isClaim(value: unknown): value is ClaimResult {
  if (typeof value !== "object" || value === null) return false
  const run = value as Record<string, unknown>
  const skill = run.skill as Record<string, unknown> | undefined
  return (
    typeof run.id === "string" &&
    typeof run.version === "number" &&
    typeof run.packageDigest === "string" &&
    typeof run.requestText === "string" &&
    Array.isArray(run.attachments) &&
    typeof run.limits === "object" &&
    run.limits !== null &&
    typeof skill?.name === "string" &&
    typeof skill.version === "string" &&
    (run.executorSecret === undefined || typeof run.executorSecret === "string")
  )
}

/** The fields every post-claim call carries in its body (E7-E9). */
const proof = (auth: ExecutorAuth) => ({
  machineId: auth.machineId,
  version: auth.version,
  packageDigest: auth.packageDigest,
})

const runPath = (runId: string, rest: string) => `/chat/executor-runs/${encodeURIComponent(runId)}/${rest}`

type CallOptions = { readonly secret?: string; readonly form?: FormData; readonly timeoutMs?: number }

/** The chat API calls the daemon makes, with the redrob-auth bearer (the `/schedules` hive routes take it too). */
export class ChatApi {
  constructor(
    private readonly base: string,
    private readonly tokens: AccessTokens,
  ) {}

  private async call(
    path: string,
    body?: unknown,
    method: "GET" | "POST" = "POST",
    options: CallOptions = {},
  ): Promise<Response> {
    let token = ""
    const json = body !== undefined && !options.form
    const send = async () => {
      token = await this.tokens.get()
      return fetch(`${this.base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(json ? { "Content-Type": "application/json" } : {}),
          ...(options.secret ? { [RUN_SECRET_HEADER]: options.secret } : {}),
        },
        ...(options.form ? { body: options.form } : json ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
      })
    }
    let response = await send()
    if (response.status === 401) {
      this.tokens.invalidate(token)
      response = await send()
    }
    if (!response.ok) {
      const body = [403, 409, 422].includes(response.status) ? await response.json().catch(() => undefined) : undefined
      const errorCode = (body as { code?: unknown } | undefined)?.code
      const expectedSeq = (body as { expectedSeq?: unknown } | undefined)?.expectedSeq
      throw new ChatError(
        response.status,
        `${path}: ${response.status}`,
        response.status === 409 ? conflictOf(body) : undefined,
        typeof errorCode === "string" ? errorCode : undefined,
        response.status === 422 && typeof expectedSeq === "number" && Number.isSafeInteger(expectedSeq)
          ? expectedSeq
          : undefined,
      )
    }
    return response
  }

  // -- executor runs (executor-contract.ts `ExecutorChatApi`, spec section 2 E5-E9) ---------------

  /** E5: claim with the wake's nonce, or (a retry) with the run secret instead. */
  async executorClaim(runId: string, body: ClaimRequest, secret?: string): Promise<ClaimResult> {
    const value = (await (await this.call(runPath(runId, "claim"), body, "POST", { secret })).json()) as unknown
    if (!isClaim(value)) throw new ChatError(502, "claim: malformed answer")
    return value
  }

  /** E6: a short-lived download URL for one of the run's inputs. */
  async executorInputUrl(auth: ExecutorAuth, attachmentId: string): Promise<{ url: string; expiresIn: number }> {
    const query = new URLSearchParams({
      machineId: auth.machineId,
      version: String(auth.version),
      digest: auth.packageDigest,
    })
    const response = await this.call(
      `${runPath(auth.runId, `inputs/${encodeURIComponent(attachmentId)}/url`)}?${query}`,
      undefined,
      "GET",
      { secret: auth.secret },
    )
    const value = (await response.json()) as { url?: unknown; expiresIn?: unknown }
    if (typeof value.url !== "string") throw new ChatError(502, "input url: malformed answer")
    return { url: value.url, expiresIn: typeof value.expiresIn === "number" ? value.expiresIn : 0 }
  }

  /** E7: a progress beat; answers the run's state. */
  async executorProgress(auth: ExecutorAuth, body: ProgressRequest): Promise<Beat> {
    const response = await this.call(runPath(auth.runId, "progress"), { ...proof(auth), ...body }, "POST", {
      secret: auth.secret,
    })
    return (await response.json()) as Beat
  }

  /** E8: one result or preview file, multipart; a replay of the same `engineAttachmentId` answers `duplicate`. */
  async executorUpload(auth: ExecutorAuth, file: UploadFile): Promise<UploadResult> {
    const form = new FormData()
    form.set("machineId", auth.machineId)
    form.set("version", String(auth.version))
    form.set("packageDigest", auth.packageDigest)
    form.set("engineAttachmentId", file.engineAttachmentId)
    // Sent only for previews, so a result upload stays within an older API's field limit.
    if (file.purpose === "preview") form.set("purpose", file.purpose)
    form.set("file", new Blob([new Uint8Array(file.bytes)]), file.name)
    const response = await this.call(runPath(auth.runId, "files"), undefined, "POST", {
      secret: auth.secret,
      form,
      timeoutMs: 120_000,
    })
    return (await response.json()) as UploadResult
  }

  /** E10: one runner stage event; a replay of the same seq and body answers `duplicate`. */
  async executorEvent(auth: ExecutorAuth, body: EventRequest): Promise<EventResult> {
    const response = await this.call(runPath(auth.runId, "events"), { ...proof(auth), ...body }, "POST", {
      secret: auth.secret,
    })
    const value = (await response.json().catch(() => undefined)) as Partial<EventResult> | null | undefined
    if (
      typeof value?.duplicate !== "boolean" ||
      typeof value.version !== "number" ||
      !Number.isSafeInteger(value.version) ||
      value.version < 0
    )
      throw new ChatError(502, "event: malformed answer")
    return { duplicate: value.duplicate, version: value.version }
  }

  /** E9: how the run ended; idempotent on `completionVersion`. */
  async executorFinish(auth: ExecutorAuth, body: FinishRequest): Promise<void> {
    await this.call(runPath(auth.runId, "finish"), { ...proof(auth), ...body }, "POST", { secret: auth.secret })
  }

  async relayTicket(): Promise<RelayTicket> {
    return (await (await this.call("/mobile/relay-ticket", { as: "desk" })).json()) as RelayTicket
  }

  /** Schedule firings due on this machine, oldest first (`GET /schedules/hive/due`, hive.ts). */
  async hiveDue(machineId: string): Promise<HiveRun[]> {
    const response = await this.call(`/schedules/hive/due?machineId=${encodeURIComponent(machineId)}`, undefined, "GET")
    const body = (await response.json()) as { items?: unknown }
    return Array.isArray(body.items) ? body.items.filter(isHiveRun) : []
  }

  /** Take one firing; a `ChatError` 409 when another claim won or it is no longer due. */
  async hiveClaim(runId: string, machineId: string): Promise<HiveRun> {
    const body = (await (
      await this.call(`/schedules/runs/${encodeURIComponent(runId)}/claim`, { machineId })
    ).json()) as unknown
    if (!isHiveRun(body)) throw new ChatError(502, "claim: malformed answer")
    return body
  }

  /** Report how a claimed firing ended; `text` becomes the answer in the schedule's chat. */
  async hiveFinish(runId: string, finish: HiveFinish): Promise<void> {
    await this.call(`/schedules/runs/${encodeURIComponent(runId)}/finish`, finish)
  }

  async notify(kind: "done" | "approval", sessionId: string, title?: string, machineId?: string): Promise<void> {
    await this.call("/mobile/notify", {
      kind,
      sessionId,
      ...(title ? { title: title.slice(0, 120) } : {}),
      ...(machineId ? { machineId } : {}),
    })
  }
}
