export * as PermissionV2 from "./permission"

import { makeLocationNode } from "./effect/app-node"
import { Context, Deferred, Effect as EffectRuntime, Layer, Schema } from "effect"
import { Permission } from "@redrob-code/schema/permission"
import { EventV2 } from "./event"
import { Location } from "./location"
import { AgentV2 } from "./agent"
import { SessionV2 } from "./session"
import { SessionStore } from "./session/store"
import { Wildcard } from "./util/wildcard"
import { PermissionSaved } from "./permission/saved"
import { MobileProfile } from "./permission/mobile"

export { Effect, Rule, Ruleset } from "@redrob-code/schema/permission"
const missingAgentPermissions: Permission.Ruleset = [{ action: "*", resource: "*", effect: "deny" }]

export const ID = Permission.ID
export type ID = typeof ID.Type

export const Source = Permission.Source
export type Source = typeof Source.Type

const RequestFields = {
  sessionID: Permission.Request.fields.sessionID,
  action: Permission.Request.fields.action,
  resources: Permission.Request.fields.resources,
  save: Permission.Request.fields.save,
  metadata: Permission.Request.fields.metadata,
  source: Permission.Request.fields.source,
}

export const Request = Permission.Request
export type Request = typeof Request.Type

export const Reply = Permission.Reply
export type Reply = typeof Reply.Type

export const AssertInput = Schema.Struct({
  id: ID.pipe(Schema.optional),
  ...RequestFields,
  agent: AgentV2.ID.pipe(Schema.optional),
}).annotate({ identifier: "PermissionV2.AssertInput" })
export type AssertInput = typeof AssertInput.Type

export const ReplyInput = Schema.Struct({
  requestID: ID,
  reply: Reply,
  message: Schema.String.pipe(Schema.optional),
}).annotate({ identifier: "PermissionV2.ReplyInput" })
export type ReplyInput = typeof ReplyInput.Type

export const AskResult = Schema.Struct({
  id: ID,
  effect: Permission.Effect,
}).annotate({ identifier: "PermissionV2.AskResult" })
export type AskResult = typeof AskResult.Type

export const Event = Permission.Event

export class DeclinedError extends Schema.TaggedErrorClass<DeclinedError>()("PermissionV2.DeclinedError", {}) {}

export class CorrectedError extends Schema.TaggedErrorClass<CorrectedError>()("PermissionV2.CorrectedError", {
  feedback: Schema.String,
}) {}

export class BlockedError extends Schema.TaggedErrorClass<BlockedError>()("PermissionV2.BlockedError", {
  rules: Permission.Ruleset,
}) {}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("PermissionV2.NotFoundError", {
  requestID: ID,
}) {}

export type Error = BlockedError | CorrectedError

export function evaluate(action: string, resource: string, ...rulesets: Permission.Ruleset[]): Permission.Rule {
  return (
    rulesets
      .flat()
      .findLast((rule) => Wildcard.match(action, rule.action) && Wildcard.match(resource, rule.resource)) ?? {
      action,
      resource: "*",
      effect: "ask",
    }
  )
}

export function merge(...rulesets: Permission.Ruleset[]): Permission.Ruleset {
  return rulesets.flat()
}

/** The services one evaluation reads: the session's agent rules, saved approvals and the mobile profile. */
type EvaluationServices = {
  readonly location: Location.Interface
  readonly agents: AgentV2.Interface
  readonly sessions: SessionStore.Interface
  readonly saved: PermissionSaved.Interface
}

/**
 * What a request would get now, without registering it: `deny`, `ask` or `allow`. Shared by the service
 * and by callers that must never raise an ask (the hand-off skill preload, skill/activation.ts).
 */
export const evaluateWith = (services: EvaluationServices) => {
  const savedRules = EffectRuntime.fnUntraced(function* () {
    return (yield* services.saved.list({ projectID: services.location.project.id })).map(
      (item): Permission.Rule => ({ action: item.action, resource: item.resource, effect: "allow" }),
    )
  })

  const configured = EffectRuntime.fn("PermissionV2.configured")(function* (
    sessionID: SessionV2.ID,
    agentID?: AgentV2.ID,
  ) {
    const session = yield* services.sessions.get(sessionID)
    if (!session) return yield* new SessionV2.NotFoundError({ sessionID })
    const agent = yield* services.agents.resolve(agentID ?? session.agent)
    return agent?.permissions ?? missingAgentPermissions
  })

  const evaluateInput = EffectRuntime.fnUntraced(function* (input: AssertInput) {
    const rules = yield* configured(input.sessionID, input.agent)
    if (denied(input, rules)) return { effect: "deny" as const, rules }
    // Mobile permission profile: saved approvals do not carry over to the phone, and the session's
    // approval mode (ask / edits / all) decides what asks there (permission/mobile.ts).
    if (MobileProfile.isMobile(input.sessionID)) {
      const resources = input.resources.length > 0 ? input.resources : ["*"]
      const effects = resources.map((resource) =>
        MobileProfile.decide(
          input.sessionID,
          input.action,
          resource,
          evaluate(input.action, resource, rules).effect,
          input.metadata,
        ),
      )
      const effect: Permission.Effect = effects.includes("ask") ? "ask" : "allow"
      return { effect, rules }
    }
    const all = [...rules, ...(yield* savedRules())]
    const effects = input.resources.map((resource) => evaluate(input.action, resource, all).effect)
    const effect: Permission.Effect = effects.includes("deny") ? "deny" : effects.includes("ask") ? "ask" : "allow"
    return { effect, rules: all }
  })

  return { savedRules, configured, evaluateInput }
}

function denied(input: AssertInput, rules: Permission.Ruleset) {
  return input.resources.some((resource) => evaluate(input.action, resource, rules).effect === "deny")
}

export interface Interface {
  readonly ask: (input: AssertInput) => EffectRuntime.Effect<AskResult, SessionV2.NotFoundError>
  readonly assert: (input: AssertInput) => EffectRuntime.Effect<void, Error | SessionV2.NotFoundError>
  readonly reply: (input: ReplyInput) => EffectRuntime.Effect<void, NotFoundError>
  readonly get: (id: ID) => EffectRuntime.Effect<Request | undefined>
  readonly forSession: (sessionID: SessionV2.ID) => EffectRuntime.Effect<ReadonlyArray<Request>>
  readonly list: () => EffectRuntime.Effect<ReadonlyArray<Request>>
}

export class Service extends Context.Service<Service, Interface>()("@redrob/v2/Permission") {}

interface Pending {
  readonly request: Request
  readonly agent?: AgentV2.ID
  readonly deferred: Deferred.Deferred<void, DeclinedError | CorrectedError>
}

const layer = Layer.effect(
  Service,
  EffectRuntime.gen(function* () {
    const events = yield* EventV2.Service
    const location = yield* Location.Service
    const agents = yield* AgentV2.Service
    const sessions = yield* SessionStore.Service
    const saved = yield* PermissionSaved.Service
    const pending = new Map<ID, Pending>()

    yield* EffectRuntime.addFinalizer(() =>
      EffectRuntime.forEach(pending.values(), (item) => Deferred.fail(item.deferred, new DeclinedError()), {
        discard: true,
      }).pipe(
        EffectRuntime.ensuring(
          EffectRuntime.sync(() => {
            pending.clear()
          }),
        ),
      ),
    )

    const { savedRules, configured, evaluateInput } = evaluateWith({ location, agents, sessions, saved })

    function relevant(input: AssertInput, rules: Permission.Ruleset) {
      return rules.filter((rule) => Wildcard.match(input.action, rule.action))
    }

    /** Answers one pending request `always` once: it leaves the map first, so a second settle is a no-op. */
    const settle = (id: ID, item: Pending) =>
      EffectRuntime.gen(function* () {
        if (pending.get(id) !== item) return
        pending.delete(id)
        yield* events.publish(Event.Replied, { sessionID: item.request.sessionID, requestID: id, reply: "always" })
        yield* Deferred.succeed(item.deferred, undefined)
      })

    /** The session's pending requests that a new grant or run scope now allows go through. */
    const sweep = (sessionID: SessionV2.ID) =>
      EffectRuntime.uninterruptible(
        EffectRuntime.gen(function* () {
          for (const [id, item] of [...pending]) {
            if (item.request.sessionID !== sessionID) continue
            const result = yield* evaluateInput({ ...item.request, agent: item.agent }).pipe(
              EffectRuntime.catchTag("Session.NotFoundError", () => EffectRuntime.succeed(undefined)),
            )
            if (result?.effect === "allow") yield* settle(id, item)
          }
        }),
      )

    // Every folder grant and run scope set (permission/mobile.ts, permission/run-scope.ts) sweeps the session.
    const runFork = EffectRuntime.runForkWith(yield* EffectRuntime.context())
    const stopListening = MobileProfile.onGrant((sessionID) => {
      if ([...pending.values()].some((item) => item.request.sessionID === sessionID))
        runFork(sweep(SessionV2.ID.make(sessionID)))
    })
    yield* EffectRuntime.addFinalizer(() => EffectRuntime.sync(stopListening))

    function request(input: AssertInput): Request {
      return {
        id: input.id ?? ID.create(),
        sessionID: input.sessionID,
        action: input.action,
        resources: input.resources,
        save: input.save,
        metadata: input.metadata,
        source: input.source,
      }
    }

    const create = (request: Request, agent?: AgentV2.ID) =>
      EffectRuntime.uninterruptible(
        EffectRuntime.gen(function* () {
          const deferred = yield* Deferred.make<void, DeclinedError | CorrectedError>()
          const item = { request, agent, deferred }
          if (pending.has(request.id)) return yield* EffectRuntime.die(`Duplicate pending permission ID: ${request.id}`)
          pending.set(request.id, item)
          yield* events
            .publish(Event.Asked, request)
            .pipe(EffectRuntime.onError(() => EffectRuntime.sync(() => pending.delete(request.id))))
          return item
        }),
      )

    const ask = EffectRuntime.fn("PermissionV2.ask")(function* (input: AssertInput) {
      const result = yield* evaluateInput(input)
      const value = request(input)
      if (result.effect === "ask") yield* create(value, input.agent)
      return { id: value.id, effect: result.effect }
    })

    const assert = EffectRuntime.fn("PermissionV2.assert")((input: AssertInput) =>
      EffectRuntime.uninterruptibleMask((restore) =>
        EffectRuntime.gen(function* () {
          // A grant that lands between the evaluation and the registration would miss this request: the
          // sweep ran before it was pending. Re-evaluate when the session's grant epoch moved meanwhile.
          const epoch = MobileProfile.grantEpoch(input.sessionID)
          const result = yield* evaluateInput(input)
          if (result.effect === "deny") {
            return yield* new BlockedError({
              rules: relevant(input, result.rules),
            })
          }
          if (result.effect === "allow") return
          const item = yield* create(request(input), input.agent)
          if (MobileProfile.grantEpoch(input.sessionID) !== epoch) {
            const again = yield* evaluateInput(input).pipe(
              EffectRuntime.catchTag("Session.NotFoundError", () => EffectRuntime.succeed(undefined)),
            )
            if (again?.effect === "allow") yield* settle(item.request.id, item)
          }
          return yield* restore(Deferred.await(item.deferred)).pipe(
            EffectRuntime.catchTag("PermissionV2.DeclinedError", (error) => EffectRuntime.die(error)),
            EffectRuntime.ensuring(
              EffectRuntime.sync(() => {
                pending.delete(item.request.id)
              }),
            ),
          )
        }),
      ),
    )

    const reply = EffectRuntime.fn("PermissionV2.reply")((input: ReplyInput) =>
      EffectRuntime.uninterruptible(
        EffectRuntime.gen(function* () {
          const existing = pending.get(input.requestID)
          if (!existing) return yield* new NotFoundError({ requestID: input.requestID })
          yield* events.publish(Event.Replied, {
            sessionID: existing.request.sessionID,
            requestID: existing.request.id,
            reply: input.reply,
          })

          if (input.reply === "reject") {
            yield* Deferred.fail(
              existing.deferred,
              input.message ? new CorrectedError({ feedback: input.message }) : new DeclinedError(),
            )
            pending.delete(input.requestID)
            for (const [id, item] of pending) {
              if (item.request.sessionID !== existing.request.sessionID) continue
              yield* events.publish(Event.Replied, {
                sessionID: item.request.sessionID,
                requestID: item.request.id,
                reply: "reject",
              })
              yield* Deferred.fail(item.deferred, new DeclinedError())
              pending.delete(id)
            }
            return
          }

          // A device's `always` is never saved. On an outside folder that offered it (`save`, set only for an
          // existing folder) it grants that folder for the session's run (permission/mobile.ts); on anything
          // else it is `once`. Then the session's other pending requests the grant now covers go through.
          if (MobileProfile.isMobile(existing.request.sessionID)) {
            const folder = existing.request.save?.[0]?.replace(/[\\/]\*$/, "")
            // Out of the map before the grant, so the grant's own sweep never answers this request again.
            pending.delete(input.requestID)
            const granted =
              input.reply === "always" &&
              existing.request.action === "external_directory" &&
              folder !== undefined &&
              folder !== existing.request.save?.[0] &&
              MobileProfile.grant(existing.request.sessionID, folder)
            yield* Deferred.succeed(existing.deferred, undefined)
            pending.delete(input.requestID)
            if (!granted) return
            yield* sweep(existing.request.sessionID)
            return
          }

          if (input.reply === "always" && existing.request.save?.length) {
            yield* saved.add({
              projectID: location.project.id,
              action: existing.request.action,
              resources: existing.request.save,
            })
          }
          yield* Deferred.succeed(existing.deferred, undefined)
          pending.delete(input.requestID)
          if (input.reply !== "always" || !existing.request.save?.length) return

          const rememberedRules = yield* savedRules()
          for (const [id, item] of pending) {
            const input = { ...item.request }
            const rules = yield* configured(item.request.sessionID, item.agent).pipe(
              EffectRuntime.catchTag("Session.NotFoundError", () => EffectRuntime.succeed(undefined)),
            )
            if (!rules) continue
            if (denied(input, rules)) continue
            // A saved approval never answers a mobile session's pending request.
            if (MobileProfile.isMobile(item.request.sessionID)) continue
            const effective = [...rules, ...rememberedRules]
            if (
              !item.request.resources.every(
                (resource) => evaluate(item.request.action, resource, effective).effect === "allow",
              )
            )
              continue
            yield* events.publish(Event.Replied, {
              sessionID: item.request.sessionID,
              requestID: item.request.id,
              reply: "always",
            })
            yield* Deferred.succeed(item.deferred, undefined)
            pending.delete(id)
          }
        }),
      ),
    )

    const list = EffectRuntime.fn("PermissionV2.list")(function* () {
      return Array.from(pending.values(), (item) => item.request)
    })

    const get = EffectRuntime.fn("PermissionV2.get")(function* (id: ID) {
      return pending.get(id)?.request
    })

    const forSession = EffectRuntime.fn("PermissionV2.forSession")(function* (sessionID: SessionV2.ID) {
      return Array.from(pending.values(), (item) => item.request).filter((request) => request.sessionID === sessionID)
    })

    return Service.of({ ask, assert, reply, get, forSession, list })
  }),
)

export const locationLayer = layer.pipe(Layer.provideMerge(AgentV2.locationLayer))

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: () => [EventV2.node, Location.node, AgentV2.node, SessionStore.node, PermissionSaved.node],
})
