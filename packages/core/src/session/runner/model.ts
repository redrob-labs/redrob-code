export * as SessionRunnerModel from "./model"

import { makeLocationNode } from "../../effect/app-node"
import { LLMError, type LLMRequest, type Model } from "@redrob-code/llm"
import * as AnthropicMessages from "@redrob-code/llm/protocols/anthropic-messages"
import * as OpenAICompatibleChat from "@redrob-code/llm/protocols/openai-compatible-chat"
import * as OpenAIResponses from "@redrob-code/llm/protocols/openai-responses"
import { Auth, type AnyRoute, type TransportDef, type TransportRuntime } from "@redrob-code/llm/route"
import { Context, Effect, Layer, Schema, Stream } from "effect"
import { HttpClientRequest } from "effect/unstable/http"
import { produce } from "immer"
import { gzipSync } from "node:zlib"
import { Catalog } from "../../catalog"
import { Credential } from "../../credential"
import { Integration } from "../../integration"
import { ModelV2 } from "../../model"
import {
  CONSOLE_OUTPUT_DELTA,
  consoleCharLimit,
  consoleRequestId,
  describeConsoleSwitch,
  parseConsoleCharLimit,
  rememberConsoleCharLimit,
  routeConsoleBody,
  type ConsoleAttempt,
  type ConsoleRouteBudget,
  type ConsoleTiming,
} from "../../plugin/provider/redrob-body-budget"
import { ProviderV2 } from "../../provider"
import { SessionSchema } from "../schema"

export class ModelNotSelectedError extends Schema.TaggedErrorClass<ModelNotSelectedError>()(
  "SessionRunnerModel.ModelNotSelectedError",
  {
    sessionID: SessionSchema.ID,
  },
) {
  override get message() {
    return `No model is available for session ${this.sessionID}`
  }
}

export class ModelUnavailableError extends Schema.TaggedErrorClass<ModelUnavailableError>()(
  "SessionRunnerModel.ModelUnavailableError",
  {
    providerID: ProviderV2.ID,
    modelID: ModelV2.ID,
  },
) {
  override get message() {
    return `Model unavailable: ${this.providerID}/${this.modelID}`
  }
}

export class VariantUnavailableError extends Schema.TaggedErrorClass<VariantUnavailableError>()(
  "SessionRunnerModel.VariantUnavailableError",
  {
    providerID: ProviderV2.ID,
    modelID: ModelV2.ID,
    variant: ModelV2.VariantID,
  },
) {
  override get message() {
    return `Variant unavailable for ${this.providerID}/${this.modelID}: ${this.variant}`
  }
}

export class UnsupportedApiError extends Schema.TaggedErrorClass<UnsupportedApiError>()(
  "SessionRunnerModel.UnsupportedApiError",
  {
    providerID: ProviderV2.ID,
    modelID: ModelV2.ID,
    api: Schema.String,
  },
) {
  override get message() {
    return `Unsupported API for ${this.providerID}/${this.modelID}: ${this.api}`
  }
}

export type Error =
  | ModelNotSelectedError
  | ModelUnavailableError
  | VariantUnavailableError
  | UnsupportedApiError
  | Integration.AuthorizationError

export interface Interface {
  readonly resolve: (session: SessionSchema.Info) => Effect.Effect<Model, Error>
}

export class Service extends Context.Service<Service, Interface>()("@redrob/v2/SessionRunnerModel") {}

/** Test or embedding seam for supplying a model resolver directly. */
export const layerWith = (resolve: Interface["resolve"]) => Layer.succeed(Service, Service.of({ resolve }))

const apiKey = (model: ModelV2.Info, credential?: Credential.Value) => {
  if (credential?.type === "key") return Auth.value(credential.key)
  if (credential?.type === "oauth") return Auth.value(credential.access)
  const value = model.request.body.apiKey ?? model.api.settings?.apiKey
  if (typeof value === "string") return Auth.value(value)
}

const withDefaults = (model: ModelV2.Info, route: AnyRoute) => {
  const body = model.request.body
  const httpBody = Object.hasOwn(body, "apiKey")
    ? Object.fromEntries(Object.entries(body).filter(([key]) => key !== "apiKey"))
    : body
  return route.with({
    provider: model.providerID,
    endpoint: model.api.url === undefined ? undefined : { baseURL: model.api.url },
    headers: model.request.headers,
    http: { body: httpBody },
    limits: { context: model.limit.context, output: model.limit.output },
  })
}

const withVariant = (
  model: ModelV2.Info,
  variantID: ModelV2.VariantID | undefined,
): Effect.Effect<ModelV2.Info, VariantUnavailableError> => {
  const id = variantID === "default" || variantID === undefined ? model.request.variant : variantID
  const variant = model.variants.find((item) => item.id === id)
  if (!variant && variantID !== undefined && variantID !== "default")
    return Effect.fail(
      new VariantUnavailableError({
        providerID: model.providerID,
        modelID: model.id,
        variant: variantID,
      }),
    )
  return Effect.succeed(
    variant
      ? produce(model, (draft) => {
          Object.assign(draft.request.headers, variant.headers)
          Object.assign(draft.request.body, variant.body)
        })
      : model,
  )
}

/** The console's "longer than this model accepts (N characters ...)" limit, from a failed request. */
const consoleLengthLimit = (error: unknown) => {
  if (!(error instanceof LLMError) || error.reason._tag !== "InvalidRequest") return undefined
  const status = error.reason.http?.response?.status
  if (status !== undefined && status !== 400 && status !== 413) return undefined
  return parseConsoleCharLimit(error.reason.http?.body ?? error.reason.message)
}

/** Bytes of a prepared HTTP request's body (HttpBody `Uint8Array`), else 0. */
const bodyBytes = (prepared: object) => {
  const body = "request" in prepared ? (prepared.request as { body?: { body?: unknown } }).body?.body : undefined
  return body instanceof Uint8Array ? body.byteLength : 0
}

/** Console bodies smaller than this go plain: gzip would save little upload time. */
export const CONSOLE_GZIP_MIN_BYTES = 8 * 1024

/**
 * The prepared console request with its body gzipped (`content-encoding: gzip`; the console's JSON
 * body parser inflates it), or undefined when the body is small or does not shrink. 270 KB of
 * session JSON is about 69 KB on the wire (PLAN-CODE-SPEED-v4 E3).
 */
const gzipped = <Prepared extends object>(prepared: Prepared) => {
  if (!("request" in prepared)) return undefined
  const request = prepared.request as HttpClientRequest.HttpClientRequest
  const body = request.body
  if (body._tag !== "Uint8Array" || body.body.byteLength < CONSOLE_GZIP_MIN_BYTES) return undefined
  const wire = gzipSync(body.body)
  if (wire.byteLength >= body.body.byteLength) return undefined
  const next = request.pipe(
    HttpClientRequest.bodyUint8Array(wire, body.contentType),
    HttpClientRequest.setHeader("content-encoding", "gzip"),
  )
  return { prepared: { ...prepared, request: next } as Prepared, bytes: wire.byteLength }
}

/**
 * Whether the console (or a proxy in front of it) refused the gzipped body: 415 from an encoding it
 * does not inflate, or 400 from its JSON parser reading raw gzip bytes after a proxy stripped the
 * header. The console's error filter keeps body-parser's message (it names the gzip magic byte
 * \u001f) but not its `entity.parse.failed` type, so both are accepted.
 */
const compressionRefused = (error: unknown) => {
  if (!(error instanceof LLMError) || !("http" in error.reason)) return false
  const status = error.reason.http?.response?.status
  if (status === 415) return true
  if (status !== 400) return false
  const body = error.reason.http?.body ?? ""
  return body.includes("entity.parse.failed") || (/JSON/.test(body) && /\\u001f|\u001f/i.test(body))
}

// Console requests are shrunk to the console's byte limit and the model's learned character limit
// before they are sent, and a step whose images the selected model cannot take goes to a vision model
// for that one request (routeConsoleBody). When the console reports the model's character limit, it is
// remembered (not for a router id such as `auto`) and the same request is re-sent once, budgeted to it,
// before the error reaches the runner (which then compacts; the compaction request goes through here
// too).
const withConsoleBodyBudget = <Body, Prepared extends object>(
  transport: TransportDef<Body, Prepared, unknown>,
): TransportDef<Body, Prepared, unknown> => {
  type Input = Parameters<TransportDef<Body, Prepared, unknown>["prepare"]>[0]
  // The unbudgeted input each prepared request came from, the model id it was sent to, and the
  // character limit it was already budgeted to, for the one re-send.
  // A gzipped request also keeps its plain twin, for the one plain re-send when compression is refused.
  const inputs = new WeakMap<
    Prepared,
    {
      input: Input
      model: string | undefined
      chars: number | undefined
      attempt: ConsoleAttempt
      plain?: Prepared
    }
  >()
  const modelOf = (body: unknown) =>
    body !== null && typeof body === "object" && "model" in body && typeof body.model === "string"
      ? body.model
      : undefined
  const prepare = (input: Input, limit?: ConsoleRouteBudget, attempt = 1) =>
    Effect.gen(function* () {
      const route = routeConsoleBody(input.body, limit)
      if (route.switched) yield* Effect.logInfo(describeConsoleSwitch(route.switched))
      const prepared = yield* transport.prepare({ ...input, body: route.body })
      const model = modelOf(route.body)
      // Budgets, routing and `bytes` stay in plain bytes; only `wireBytes` is what went out.
      const bytes = bodyBytes(prepared)
      const sent = {
        input,
        model,
        chars: limit?.charsByModel?.[model ?? ""] ?? consoleCharLimit(model),
        attempt: {
          attempt,
          bytes,
          budgeted: route.body !== input.body,
          cutBytes: route.cutBytes,
        },
      }
      inputs.set(prepared, { ...sent, attempt: { ...sent.attempt, wireBytes: bytes, encoding: "identity" } })
      const compressed = gzipped(prepared)
      if (compressed === undefined) return prepared
      inputs.set(compressed.prepared, {
        ...sent,
        attempt: { ...sent.attempt, wireBytes: compressed.bytes, encoding: "gzip" },
        plain: prepared,
      })
      return compressed.prepared
    })
  // One "console request timing" line per send, the same fields as the V1 fetch wrapper
  // (packages/redrob/src/provider/provider.ts timeConsoleSend). shortcut: the executor's own
  // 429/5xx retries happen inside one execute, so headersMs includes them.
  const timed = (prepared: Prepared, request: LLMRequest, runtime: TransportRuntime) => {
    const sent = inputs.get(prepared)
    if (sent === undefined) return transport.frames(prepared, request, runtime)
    const sentAt = Date.now()
    let line: ConsoleTiming = { session: request.http?.headers?.["X-Session-Id"], ...sent.attempt, sentAt }
    let logged = false
    const log = (extra: Partial<ConsoleTiming> = {}) =>
      Effect.suspend(() => {
        if (logged) return Effect.void
        logged = true
        return Effect.logInfo("console request timing", { ...line, ...extra })
      })
    const responded = (status: number | undefined, header: (name: string) => string | undefined) =>
      Effect.sync(() => {
        line = { ...line, headersMs: Date.now() - sentAt, status, requestId: consoleRequestId(header) }
      })
    const http = {
      ...runtime.http,
      execute: (outgoing: Parameters<TransportRuntime["http"]["execute"]>[0]) =>
        runtime.http.execute(outgoing).pipe(
          Effect.tap((response) => responded(response.status, (name) => response.headers[name])),
          Effect.tapError((error) => {
            const response = "http" in error.reason ? error.reason.http?.response : undefined
            return response ? responded(response.status, (name) => response.headers[name]) : Effect.void
          }),
        ),
    }
    return transport.frames(prepared, request, { ...runtime, http }).pipe(
      Stream.tap((frame) =>
        typeof frame === "string" && CONSOLE_OUTPUT_DELTA.test(frame)
          ? log({ firstDeltaMs: Date.now() - sentAt })
          : Effect.void,
      ),
      Stream.tapError((error) => log({ error: error.reason._tag })),
      Stream.ensuring(log()),
    )
  }
  return {
    ...transport,
    prepare: (input) => prepare(input),
    frames: (first, request, runtime) => {
      let started = false
      let gzipRefused = false
      const send = (prepared: Prepared): ReturnType<TransportDef<Body, Prepared, unknown>["frames"]> =>
        timed(prepared, request, runtime).pipe(
          Stream.tap(() => Effect.sync(() => void (started = true))),
          Stream.catch((error) => {
            const sent = inputs.get(prepared)
            // Compression refused before any frame arrived: the same request once more, plain.
            if (!started && sent?.plain !== undefined && compressionRefused(error)) {
              gzipRefused = true
              return send(sent.plain)
            }
            const limit = started || sent === undefined ? undefined : consoleLengthLimit(error)
            const model = sent?.model
            if (sent === undefined || limit === undefined || model === undefined) return Stream.fail(error)
            // Already budgeted to this limit: re-sending would send the same body.
            if (sent.chars === limit) return Stream.fail(error)
            const remembered = rememberConsoleCharLimit(model, limit)
            return Stream.unwrap(
              prepare(sent.input, remembered ? undefined : { charsByModel: { [model]: limit } }, 2).pipe(
                // The one re-budgeted resend goes out directly (not through `send`), plain once gzip was refused.
                Effect.map((next) => timed(gzipRefused ? (inputs.get(next)?.plain ?? next) : next, request, runtime)),
              ),
            )
          }),
        )
      return send(first)
    },
  }
}

const apiName = (model: ModelV2.Info) =>
  model.api.type === "aisdk" ? `${model.api.type}:${model.api.package}` : model.api.type

export const fromCatalogModel = (
  model: ModelV2.Info,
  credential?: Credential.Value,
): Effect.Effect<Model, UnsupportedApiError> => {
  const resolved =
    credential?.type !== "key" || credential.metadata === undefined
      ? model
      : produce(model, (draft) => {
          Object.assign(draft.request.body, credential.metadata)
        })
  const key = apiKey(resolved, credential)
  if (resolved.api.type === "aisdk" && resolved.api.package === "@ai-sdk/openai") {
    return Effect.succeed(
      withDefaults(resolved, OpenAIResponses.route)
        .with({ auth: key === undefined ? Auth.none : Auth.bearer(key) })
        .model({ id: resolved.api.id }),
    )
  }
  if (resolved.api.type === "aisdk" && resolved.api.package === "@ai-sdk/anthropic") {
    return Effect.succeed(
      withDefaults(resolved, AnthropicMessages.route)
        .with({ auth: key === undefined ? Auth.none : Auth.header("x-api-key", key) })
        .model({ id: resolved.api.id }),
    )
  }
  if (resolved.api.type === "aisdk" && resolved.api.package === "@ai-sdk/openai-compatible" && resolved.api.url) {
    // The console (Vercel) rejects bodies over 2 MB, so its requests, compaction included, are
    // shrunk to CONSOLE_MAX_BODY_BYTES before encoding. See ../../plugin/provider/redrob-body-budget.ts.
    const route =
      resolved.providerID === ProviderV2.ID.redrob
        ? OpenAICompatibleChat.route.with({ transport: withConsoleBodyBudget(OpenAICompatibleChat.route.transport) })
        : OpenAICompatibleChat.route
    return Effect.succeed(
      withDefaults(resolved, route)
        .with({ auth: key === undefined ? Auth.none : Auth.bearer(key) })
        .model({ id: resolved.api.id }),
    )
  }
  return Effect.fail(
    new UnsupportedApiError({
      providerID: resolved.providerID,
      modelID: resolved.id,
      api: apiName(resolved),
    }),
  )
}

export const resolve = (session: SessionSchema.Info, model: ModelV2.Info, credential?: Credential.Value) =>
  withVariant(model, session.model?.variant).pipe(Effect.flatMap((model) => fromCatalogModel(model, credential)))

export const supported = (model: ModelV2.Info) =>
  model.api.type === "aisdk" &&
  (model.api.package === "@ai-sdk/openai" ||
    model.api.package === "@ai-sdk/anthropic" ||
    (model.api.package === "@ai-sdk/openai-compatible" && model.api.url !== undefined))

/** How long a turn waits for the location's catalog to finish loading. */
const LOAD_WAIT = "30 seconds"

/** Resolves models from the catalog belonging to the current Location runtime. */
export const locationLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const catalog = yield* Catalog.Service
    const integrations = yield* Integration.Service
    return Service.of({
      resolve: Effect.fn("SessionRunnerModel.resolve")(function* (session) {
        // Location plugins populate and filter the catalog asynchronously during layer startup, and
        // the catalog stays empty until that boot ends (it includes the console `/models` fetch).
        // A session's first turn right after a location starts (the desk relay's phone and web
        // turns after `redrob service restart`) waits for it rather than fail "No model is
        // available". Bounded: a boot that never ends must not hang the turn.
        yield* catalog.loaded().pipe(Effect.timeoutOption(LOAD_WAIT))
        const defaultModel = session.model ? undefined : yield* catalog.model.default()
        const selected = session.model
          ? (yield* catalog.model.available()).find(
              (model) => model.providerID === session.model?.providerID && model.id === session.model.id,
            )
          : defaultModel && supported(defaultModel)
            ? defaultModel
            : (yield* catalog.model.available()).find(supported)
        if (!selected && session.model)
          return yield* new ModelUnavailableError({
            providerID: session.model.providerID,
            modelID: session.model.id,
          })
        if (!selected) return yield* new ModelNotSelectedError({ sessionID: session.id })
        const provider = yield* catalog.provider.get(selected.providerID)
        const connection = yield* integrations.connection.active(
          provider?.integrationID ?? Integration.ID.make(selected.providerID),
        )
        return yield* resolve(
          session,
          selected,
          connection ? yield* integrations.connection.resolve(connection) : undefined,
        )
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer: locationLayer,
  deps: () => [Catalog.node, Integration.node],
})
